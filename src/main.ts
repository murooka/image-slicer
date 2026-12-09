import "./style.css";
import { zipSync } from "fflate";
import { cutBounds, loupeRect, nudgeCut, recordNudge, type NudgeSeries } from "./finetune";
import { checkSegments, planSlices } from "./planner";
import { computeScores, DEFAULT_SCORE_PARAMS } from "./scoring";
import type { Features, ScoreParams, Segment, SliceParams, Zone } from "./types";
import type { ExportedSlice, OutputFormat, WorkerRequest, WorkerResponse } from "./worker";
import { setupPwa } from "./pwa";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const fileInput = $<HTMLInputElement>("file");
const drop = $<HTMLLabelElement>("drop");
const dropText = $("drop-text");
const imageInfo = $("image-info");
const exportButton = $<HTMLButtonElement>("export");
const progress = $("progress");
const progressPhase = $("progress-phase");
const progressPct = $("progress-pct");
const progressBar = $("progress-bar");
const message = $("message");
const summary = $("summary");
const preview = $("preview");
const previewImg = $<HTMLImageElement>("preview-img");
const overlay = $("overlay");
const results = $<HTMLDialogElement>("results");
const resultsOpenButton = $<HTMLButtonElement>("results-open");
const resultsMessage = $("results-message");
const sliceList = $("slice-list");
const zipButton = $<HTMLButtonElement>("zip");
const htmlOutput = $<HTMLTextAreaElement>("html");
const zoneCount = $("zone-count");
const clearZonesButton = $<HTMLButtonElement>("clear-zones");
const toolbar = $("toolbar");
const modeBadge = $("mode-badge");
const manualBar = $("manual-bar");
const undoButton = $<HTMLButtonElement>("undo");
const revertButton = $<HTMLButtonElement>("revert");
const previewHint = $("preview-hint");
const loupe = $("loupe");
const loupePos = $("loupe-pos");
const loupeCanvas = $<HTMLCanvasElement>("loupe-canvas");
const nudgeUpButton = $<HTMLButtonElement>("nudge-up");
const nudgeDownButton = $<HTMLButtonElement>("nudge-down");

const num = (id: string) => Number($<HTMLInputElement>(id).value);
const str = (id: string) => $<HTMLInputElement>(id).value;

// 初期値として設定しておき、リセット時に defaultValue へ戻せるようにする
for (const [key, value] of Object.entries(DEFAULT_SCORE_PARAMS)) {
  $<HTMLInputElement>(key).defaultValue = String(value);
}

const initialDropText = dropText.innerHTML;
const initialSummary = summary.textContent;

let worker = createWorker();

let features: Features | null = null;
let scores: Float32Array | null = null;
let scoreKey = "";
let segments: Segment[] = [];
let forced: number[] = [];
/** 人が指定した分割禁止範囲（画像の px 座標） */
let zones: Zone[] = [];
/** 手動編集モードの分割位置。null なら自動モード */
let manualCuts: number[] | null = null;
/** 手動編集の履歴（編集前の分割位置） */
let undoStack: number[][] = [];
/** 選ばれた分割線の位置（画像の px）。null なら選ばれていない */
let selectedCut: number | null = null;
/** 選ばれた分割線への一連の 1px 送り（続けての送りを元に戻すの 1 段にまとめる）。null なら送りの最中ではない */
let nudgeSeries: NudgeSeries | null = null;
/** 分割線を押している最中か（押してから離すまで。ドラッグしていなくても立つ） */
let pressingCut = false;
/** 拡大図の横の中心（画像の px）。分割線を押した位置に合わせる */
let loupeX = 0;
let exported: { name: string; slice: ExportedSlice }[] = [];
let previewUrl: string | null = null;
let busy = false;

function send(req: WorkerRequest): void {
  worker.postMessage(req);
}

function createWorker(): Worker {
  const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  w.onmessage = onWorkerMessage;
  w.onerror = (e) => {
    setBusy(false);
    hideProgress();
    setMessage(`処理中にエラーが発生しました: ${e.message}`, "error");
  };
  return w;
}

function onWorkerMessage(e: MessageEvent<WorkerResponse>): void {
  const msg = e.data;
  switch (msg.type) {
    case "progress":
      showProgress(msg.phase, msg.done, msg.total);
      break;
    case "analyzed":
      features = msg.features;
      scores = null;
      setBusy(false);
      hideProgress();
      replan();
      break;
    case "exported":
      setBusy(false);
      hideProgress();
      showResults(msg.slices);
      break;
    case "error":
      setBusy(false);
      hideProgress();
      setMessage(msg.message, "error");
      break;
  }
}

// ---- 画像の読み込み ----

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  if (file) loadFile(file);
});

drop.addEventListener("dragover", (e) => {
  e.preventDefault();
  drop.classList.add("dragover");
});
drop.addEventListener("dragleave", () => drop.classList.remove("dragover"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("dragover");
  const file = e.dataTransfer?.files[0];
  if (file) loadFile(file);
});

function loadFile(file: File): void {
  if (busy) return;
  if (!file.type.startsWith("image/")) {
    setMessage("画像ファイルを選択してください", "error");
    return;
  }
  features = null;
  scores = null;
  segments = [];
  forced = [];
  zones = [];
  manualCuts = null;
  undoStack = [];
  deselectCut();
  updateControls();
  clearResults();
  overlay.replaceChildren();
  setMessage("");
  dropText.textContent = file.name;
  imageInfo.textContent = `${formatBytes(file.size)}`;

  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(file);
  previewImg.src = previewUrl;
  preview.hidden = false;
  summary.textContent = "解析中…";

  setBusy(true);
  send({ type: "analyze", file });
}

// ---- 分割位置の計算 ----

let replanTimer = 0;
for (const id of ["minHeight", "maxHeight", "maxCount", "bandSize", "wBand", "wEdge", "wFlat"]) {
  $(id).addEventListener("input", () => {
    deselectCut();
    clearTimeout(replanTimer);
    replanTimer = window.setTimeout(replan, 150);
  });
}

const sliceParams = (): SliceParams => ({ minHeight: num("minHeight"), maxHeight: num("maxHeight"), maxCount: num("maxCount") });

function replan(): void {
  if (!features) return;
  const { width, height } = features;
  imageInfo.textContent = `${width} × ${height}px`;
  clearResults();
  if (manualCuts) {
    renderManual();
    return;
  }

  const sp: ScoreParams = { bandSize: num("bandSize"), wBand: num("wBand"), wEdge: num("wEdge"), wFlat: num("wFlat") };
  const key = JSON.stringify(sp);
  if (!scores || key !== scoreKey) {
    scores = computeScores(features, sp);
    scoreKey = key;
  }

  const result = planSlices(scores, height, sliceParams(), zones);
  if (!result.ok) {
    segments = [];
    forced = [];
    deselectCut();
    overlay.replaceChildren();
    summary.textContent = "分割できません";
    setMessage(result.message, "error");
    exportButton.disabled = true;
    return;
  }

  segments = result.segments;
  forced = result.forced;
  if (forced.length > 0) {
    setMessage(`${forced.length} 箇所は、ほかに条件を満たす位置がないため切らない範囲の中で分割しました（オレンジの破線）。`, "warn");
  } else {
    setMessage("");
  }
  exportButton.disabled = busy;
  drawOverlay(height);
  summary.textContent = `${segments.length} 枚に分割（${heightRange()}）`;
}

function renderManual(): void {
  const H = features!.height;
  const bounds = [0, ...manualCuts!, H];
  segments = bounds.slice(1).map((bottom, i) => ({ top: bounds[i], bottom }));
  forced = [];
  const problems = checkSegments(segments, sliceParams());
  setMessage(problems.length ? `分割条件を満たしていません（このまま書き出せます）\n${problems.join("\n")}` : "", "warn");
  exportButton.disabled = busy;
  drawOverlay(H);
  summary.textContent = `${segments.length} 枚に分割（${heightRange()}）`;
}

function heightRange(): string {
  const hs = segments.map((s) => s.bottom - s.top);
  return `高さ ${Math.min(...hs)}〜${Math.max(...hs)}px`;
}

function drawOverlay(height: number): void {
  const pct = (y: number) => `${(y / height) * 100}%`;
  const { minHeight, maxHeight } = sliceParams();
  // 分割線が変わって、選ばれていた線がなくなったら選択を解除する
  if (selectedCut !== null && !currentCuts().includes(selectedCut)) deselectCut();
  const nodes: HTMLElement[] = manualCuts
    ? []
    : zones.map((z, i) => {
        const el = document.createElement("div");
        el.className = "zone";
        el.style.top = pct(z.top);
        el.style.height = pct(z.bottom - z.top);
        el.dataset.zone = String(i);
        el.title = `${z.top}〜${z.bottom}px では切りません（クリックで解除）`;
        return el;
      });
  segments.forEach((s, i) => {
    if (i > 0) {
      const line = document.createElement("div");
      line.className = forced.includes(s.top) ? "cut forced" : "cut";
      if (s.top === selectedCut) line.classList.add("selected");
      line.style.top = pct(s.top);
      line.dataset.index = String(i - 1);
      line.title = manualCuts
        ? `${s.top}px（クリック: 選んで 1px ずつ調整 / ドラッグ: 移動）`
        : `${s.top}px（クリック: この付近では切らない / ドラッグ: 移動）`;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "cut-delete";
      del.textContent = "×";
      del.title = "この分割線を削除";
      const pos = document.createElement("span");
      pos.className = "cut-pos";
      pos.textContent = `${s.top}px`;
      line.append(del, pos);
      nodes.push(line);
    }
    const h = s.bottom - s.top;
    const label = document.createElement("div");
    label.className = manualCuts && (h > maxHeight || h < minHeight) ? "seg-label bad" : "seg-label";
    label.style.top = pct(s.top);
    label.textContent = `${i + 1}: ${h}px`;
    nodes.push(label);
  });
  overlay.replaceChildren(...nodes);
  renderSelection();
}

// ---- プレビュー上の操作 ----

const currentCuts = () => segments.slice(1).map((s) => s.top);

overlay.addEventListener("click", (e) => {
  if (busy || !features) return;
  const el = e.target as HTMLElement;
  if (el.classList.contains("cut-delete")) {
    const i = Number(el.closest<HTMLElement>(".cut")!.dataset.index);
    editCuts(currentCuts().filter((_, j) => j !== i));
  } else if (el.dataset.zone) {
    zones.splice(Number(el.dataset.zone), 1);
    onZonesChanged();
  }
});

/**
 * 分割線のドラッグで移動し、離したあとはその線を選んだままにする。
 * クリックは、自動モードでは付近を分割禁止にし、手動編集モードではその線を選ぶ
 */
overlay.addEventListener("pointerdown", (e) => {
  const target = e.target as HTMLElement;
  const line = target.closest<HTMLElement>(".cut");
  if (busy || !features || e.button !== 0 || !line || target.classList.contains("cut-delete")) return;
  e.preventDefault();
  // preventDefault でフォーカスが移らないため、入力欄に残ったフォーカスを外して ↑↓ を線の移動に使えるようにする
  (document.activeElement as HTMLElement | null)?.blur();

  const H = features.height;
  const cuts = currentCuts();
  const i = Number(line.dataset.index);
  const { lo, hi } = cutBounds(cuts, i, H);
  const pos = line.querySelector<HTMLElement>(".cut-pos")!;
  const startClientY = e.clientY;
  let dragging = false;
  let finished = false;
  let y = cuts[i];
  loupeX = toImageX(e.clientX);
  pressingCut = true;

  const onMove = (ev: PointerEvent) => {
    if (!dragging && Math.abs(ev.clientY - startClientY) < 4) return;
    dragging = true;
    line.classList.add("dragging", "selected");
    y = Math.min(hi, Math.max(lo, toImageY(ev.clientY)));
    line.style.top = `${(y / H) * 100}%`;
    pos.textContent = `${y}px`;
    loupeX = toImageX(ev.clientX);
    showLoupe(y, lo, hi);
  };
  // 離したとき・取り消されたとき・キャプチャを失ったときのどれで終わっても、終了処理は 1 回だけ行う。
  // 掴んでいた線が DOM から外れると、lostpointercapture は document に届くため document で受ける
  const onEnd = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId || finished) return;
    finished = true;
    pressingCut = false;
    line.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerup", onEnd);
    document.removeEventListener("pointercancel", onEnd);
    document.removeEventListener("lostpointercapture", onEnd);
    if (ev.type !== "pointerup" || !line.isConnected) {
      // 押している間に分割線が描き直された（掴んでいた線がもうない）ときは、古い分割位置で編集しない
      deselectCut();
      if (line.isConnected) drawOverlay(H);
    } else if (dragging) {
      if (y !== cuts[i]) editCuts(cuts.map((c, j) => (j === i ? y : c)), y);
      else selectCut(y);
    } else if (manualCuts) {
      selectCut(y);
    } else {
      const r = Math.max(1, num("zoneRadius"));
      addZone(cuts[i] - r, cuts[i] + r);
    }
  };
  line.setPointerCapture(e.pointerId);
  line.addEventListener("pointermove", onMove);
  document.addEventListener("pointerup", onEnd);
  document.addEventListener("pointercancel", onEnd);
  document.addEventListener("lostpointercapture", onEnd);
});

/** 画像上をドラッグして分割禁止範囲を指定する（タッチはスクロールと衝突するため対象外） */
previewImg.addEventListener("pointerdown", (e) => {
  if (busy || !features || manualCuts || e.button !== 0 || e.pointerType === "touch") return;
  e.preventDefault();
  const startClientY = e.clientY;
  const start = toImageY(startClientY);
  const draft = document.createElement("div");
  draft.className = "zone draft";
  overlay.append(draft);

  const range = (clientY: number) => {
    const y = toImageY(clientY);
    return { top: Math.min(start, y), bottom: Math.max(start, y) };
  };
  const onMove = (ev: PointerEvent) => {
    const { top, bottom } = range(ev.clientY);
    const H = features!.height;
    draft.style.top = `${(top / H) * 100}%`;
    draft.style.height = `${((bottom - top) / H) * 100}%`;
  };
  const onUp = (ev: PointerEvent) => {
    previewImg.removeEventListener("pointermove", onMove);
    previewImg.removeEventListener("pointerup", onUp);
    previewImg.removeEventListener("pointercancel", onUp);
    draft.remove();
    // 数 px 程度の動きはドラッグとみなさない
    if (ev.type === "pointerup" && Math.abs(ev.clientY - startClientY) >= 4) {
      const { top, bottom } = range(ev.clientY);
      addZone(top, bottom);
    }
  };
  previewImg.setPointerCapture(e.pointerId);
  previewImg.addEventListener("pointermove", onMove);
  previewImg.addEventListener("pointerup", onUp);
  previewImg.addEventListener("pointercancel", onUp);
});

/** 画像のダブルクリックで分割線を追加する。自動モードからは手動編集モードに切り替わる */
previewImg.addEventListener("dblclick", (e) => {
  if (busy || !features) return;
  const y = toImageY(e.clientY);
  const cuts = currentCuts();
  if (y <= 0 || y >= features.height || cuts.includes(y)) return;
  editCuts([...cuts, y]);
});

function toImageY(clientY: number): number {
  const rect = previewImg.getBoundingClientRect();
  const H = features!.height;
  return Math.round(Math.min(H, Math.max(0, ((clientY - rect.top) / rect.height) * H)));
}

function toImageX(clientX: number): number {
  const rect = previewImg.getBoundingClientRect();
  return ((clientX - rect.left) / rect.width) * features!.width;
}

// ---- 手動編集 ----

/**
 * 分割線を直接編集する。自動モードからは手動編集モードに切り替わる。
 * select を指定すると、編集後にその位置の分割線を選ぶ
 */
function editCuts(cuts: number[], select: number | null = null): void {
  undoStack.push(currentCuts());
  manualCuts = [...cuts].sort((a, b) => a - b);
  selectedCut = select;
  nudgeSeries = null;
  updateControls();
  replan();
}

function undo(): void {
  if (busy || !manualCuts) return;
  deselectCut();
  const prev = undoStack.pop();
  // 最初の編集まで戻したら自動モードに戻る（分割条件は編集中変えられないので同じ結果になる）
  manualCuts = undoStack.length > 0 && prev ? prev : null;
  if (!manualCuts) undoStack = [];
  updateControls();
  replan();
}

undoButton.addEventListener("click", undo);

revertButton.addEventListener("click", () => {
  if (!confirm("手動で編集した分割線を破棄して、自動分割に戻しますか？")) return;
  deselectCut();
  manualCuts = null;
  undoStack = [];
  updateControls();
  replan();
});

document.addEventListener("keydown", (e) => {
  // 説明書や書き出し結果を開いている間は背後の編集を操作しない
  if (help.open || results.open) return;
  // 分割線を押している間は、元に戻す・送り・Esc を受け付けない（掴んでいる線が描き直されるとドラッグが壊れる）
  if (pressingCut) return;
  const tag = (e.target as HTMLElement).tagName;
  const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key === "z" && !typing && manualCuts) {
    e.preventDefault();
    undo();
    return;
  }
  if (selectedCut === null || e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key === "Escape") {
    deselectCut();
  } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !typing) {
    e.preventDefault();
    nudgeSelected(e.key === "ArrowUp" ? -1 : 1);
  }
});

// ---- 選んだ分割線の微調整 ----

/** 拡大図の倍率と、写す範囲（元画像の px） */
const LOUPE_ZOOM = 8;
const LOUPE_COLS = 32;
const LOUPE_ROWS = 22;

/** y の位置の分割線を選び、拡大図を出す */
function selectCut(y: number): void {
  selectedCut = y;
  nudgeSeries = null;
  drawOverlay(features!.height);
}

/** 選択を解除し、拡大図を閉じる */
function deselectCut(): void {
  selectedCut = null;
  nudgeSeries = null;
  for (const el of overlay.querySelectorAll(".cut.selected")) el.classList.remove("selected");
  loupe.hidden = true;
}

/** 選んだ分割線を delta px 動かす。隣の分割線や画像の端は越えない */
function nudgeSelected(delta: number): void {
  if (busy || !features || pressingCut || selectedCut === null) return;
  const cuts = currentCuts();
  const i = cuts.indexOf(selectedCut);
  if (i < 0) return;
  const y = nudgeCut(cuts, i, delta, features.height);
  if (y === selectedCut) return;
  const next = cuts.map((c, j) => (j === i ? y : c));
  ({ stack: undoStack, series: nudgeSeries } = recordNudge(undoStack, nudgeSeries, cuts, next, manualCuts !== null));
  manualCuts = next;
  selectedCut = y;
  updateControls();
  replan();
}

/** 選ばれている分割線に合わせて拡大図を更新する */
function renderSelection(): void {
  if (selectedCut === null || !features) {
    loupe.hidden = true;
    return;
  }
  const cuts = currentCuts();
  const { lo, hi } = cutBounds(cuts, cuts.indexOf(selectedCut), features.height);
  showLoupe(selectedCut, lo, hi);
}

function showLoupe(y: number, lo: number, hi: number): void {
  loupe.hidden = false;
  loupePos.textContent = `${y}px`;
  nudgeUpButton.disabled = busy || pressingCut || y <= lo;
  nudgeDownButton.disabled = busy || pressingCut || y >= hi;

  // 画像全体は描き直さず、写す範囲だけをプレビューの img から補間せずに拡大する
  const s = Math.max(1, Math.round(LOUPE_ZOOM * (window.devicePixelRatio || 1)));
  if (loupeCanvas.width !== LOUPE_COLS * s) loupeCanvas.width = LOUPE_COLS * s;
  if (loupeCanvas.height !== LOUPE_ROWS * s) loupeCanvas.height = LOUPE_ROWS * s;
  const ctx = loupeCanvas.getContext("2d")!;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, loupeCanvas.width, loupeCanvas.height);
  const { width, height } = features!;
  const r = loupeRect(y, loupeX, width, height, LOUPE_COLS, LOUPE_ROWS);
  if (r) ctx.drawImage(previewImg, r.sx, r.sy, r.sw, r.sh, r.dx * s, r.dy * s, r.sw * s, r.sh * s);
}

nudgeUpButton.addEventListener("click", () => nudgeSelected(-1));
nudgeDownButton.addEventListener("click", () => nudgeSelected(1));
$("loupe-close").addEventListener("click", deselectCut);

// 拡大図と選んだ分割線の外を押したら選択を解除する
document.addEventListener("pointerdown", (e) => {
  if (loupe.hidden && selectedCut === null) return;
  const target = e.target as Element;
  if (loupe.contains(target) || target.closest(".cut.selected")) return;
  deselectCut();
});

// ---- 分割禁止範囲 ----

clearZonesButton.addEventListener("click", () => {
  zones = [];
  onZonesChanged();
});

/** 範囲を追加する。重なる・接する既存の範囲とは 1 つにまとめる */
function addZone(top: number, bottom: number): void {
  const H = features!.height;
  let z: Zone = { top: Math.max(0, Math.round(top)), bottom: Math.min(H, Math.round(bottom)) };
  const rest: Zone[] = [];
  for (const o of zones) {
    if (o.bottom >= z.top && o.top <= z.bottom) z = { top: Math.min(o.top, z.top), bottom: Math.max(o.bottom, z.bottom) };
    else rest.push(o);
  }
  zones = [...rest, z].sort((a, b) => a.top - b.top);
  onZonesChanged();
}

function onZonesChanged(): void {
  deselectCut();
  updateControls();
  replan();
}

// ---- ダイアログ（説明書・書き出し結果） ----

/** 閉じるボタンと、枠の外（背景）のクリックで閉じるようにする */
function setupDialog(dialog: HTMLDialogElement, closeButton: HTMLElement): void {
  closeButton.addEventListener("click", () => dialog.close());
  // click は押した要素と離した要素の共通祖先に発火するため、枠の中から外へのドラッグ
  // （テキストの選択やテキストエリアのリサイズ）でも target が dialog になる。
  // 押したときと離したときの両方が背景の上だったときだけ閉じる
  let downOnBackdrop = false;
  let upOnBackdrop = false;
  dialog.addEventListener("pointerdown", (e) => {
    downOnBackdrop = e.target === dialog;
  });
  dialog.addEventListener("pointerup", (e) => {
    upOnBackdrop = e.target === dialog;
  });
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog && downOnBackdrop && upOnBackdrop) dialog.close();
    downOnBackdrop = upOnBackdrop = false;
  });
}

/** 先頭までスクロールした状態で開く */
function openDialog(dialog: HTMLDialogElement): void {
  dialog.showModal();
  dialog.querySelector(".dialog-body")!.scrollTop = 0;
}

const help = $<HTMLDialogElement>("help");
setupDialog(help, $("help-close"));
$("help-open").addEventListener("click", () => openDialog(help));

setupDialog(results, $("results-close"));
resultsOpenButton.addEventListener("click", () => openDialog(results));

// ---- リセット ----

$("reset").addEventListener("click", () => {
  if ((features || busy) && !confirm("画像と編集内容をすべて破棄して、最初の状態に戻しますか？")) return;
  resetAll();
});

/** 開いた直後（画像が未選択）の状態に戻す。設定も初期値に戻す */
function resetAll(): void {
  // 解析・書き出し中なら Worker ごと止める（後から結果が届かないようにする）
  if (busy) {
    worker.terminate();
    worker = createWorker();
  }
  clearTimeout(replanTimer);
  features = null;
  scores = null;
  scoreKey = "";
  segments = [];
  forced = [];
  zones = [];
  manualCuts = null;
  undoStack = [];
  deselectCut();

  clearResults();
  overlay.replaceChildren();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  previewImg.removeAttribute("src");
  preview.hidden = true;
  fileInput.value = "";
  dropText.innerHTML = initialDropText;
  imageInfo.textContent = "";
  summary.textContent = initialSummary;

  for (const el of document.querySelectorAll<HTMLInputElement>(".panel input:not([type=file])")) el.value = el.defaultValue;
  for (const el of document.querySelectorAll<HTMLSelectElement>(".panel select")) {
    el.value = [...el.options].find((o) => o.defaultSelected)?.value ?? el.options[0].value;
  }
  for (const el of document.querySelectorAll<HTMLDetailsElement>(".panel details")) el.open = false;

  setMessage("");
  hideProgress();
  setBusy(false);
  window.scrollTo(0, 0);
}

// ---- 書き出し ----

exportButton.addEventListener("click", () => {
  if (!segments.length || busy) return;
  deselectCut();
  clearResults();
  setMessage("");
  setBusy(true);
  send({
    type: "export",
    segments,
    format: str("format") as OutputFormat,
    quality: num("quality"),
    maxBytes: Math.max(0, num("maxKB")) * 1024,
  });
});

function showResults(slices: ExportedSlice[]): void {
  const ext = str("format") === "image/png" ? "png" : "jpg";
  const digits = Math.max(2, String(slices.length).length);
  const prefix = str("prefix");
  exported = slices.map((slice, i) => ({ name: `${prefix}${String(i + 1).padStart(digits, "0")}.${ext}`, slice }));

  sliceList.replaceChildren(
    ...exported.map(({ name, slice }, i) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(slice.blob);
      a.download = name;
      a.textContent = name;
      const seg = segments[i];
      const q = slice.quality !== null ? ` / 品質 ${slice.quality}` : "";
      li.append(a, ` — ${seg.bottom - seg.top}px / ${formatBytes(slice.blob.size)}${q}`);
      if (slice.oversize) {
        li.classList.add("oversize");
        li.append("（上限超過）");
      }
      return li;
    }),
  );

  const base = str("baseUrl");
  htmlOutput.value = exported.map(({ name }) => `<img src="${base}${name}" width="100%" alt="">`).join("\n");

  // モーダルの裏のパネルは見えないため、警告はダイアログの中にも出す
  const over = slices.filter((s) => s.oversize).length;
  const warning = over > 0 ? `${over} 枚が容量の上限を超えています。最大高さを下げるか、上限を見直してください。` : "";
  if (warning) setMessage(warning, "warn");
  resultsMessage.textContent = warning;
  resultsMessage.hidden = !warning;

  resultsOpenButton.hidden = false;
  openDialog(results);
}

zipButton.addEventListener("click", async () => {
  if (!exported.length) return;
  const entries: Record<string, [Uint8Array, { level: 0 }]> = {};
  for (const { name, slice } of exported) {
    entries[name] = [new Uint8Array(await slice.blob.arrayBuffer()), { level: 0 }];
  }
  const zip = zipSync(entries);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([zip as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
  a.download = "slices.zip";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

function clearResults(): void {
  for (const a of sliceList.querySelectorAll("a")) URL.revokeObjectURL(a.href);
  sliceList.replaceChildren();
  exported = [];
  htmlOutput.value = "";
  resultsMessage.textContent = "";
  resultsMessage.hidden = true;
  resultsOpenButton.hidden = true;
  results.close();
}

// ---- 表示まわり ----

/** 状態に応じて操作できる部品を切り替える */
function updateControls(): void {
  // 書き出し中に条件が変わると結果と分割位置がずれるため、すべての入力を止める。
  // 手動編集中は自動分割用の設定（data-auto）が反映されないため止める
  for (const f of document.querySelectorAll<HTMLFieldSetElement>("fieldset")) {
    f.disabled = busy || (manualCuts !== null && "auto" in f.dataset);
  }
  zoneCount.textContent = `切らない範囲: ${zones.length} 件`;
  clearZonesButton.disabled = busy || manualCuts !== null || zones.length === 0;
  // 自動か手動かはツールバーのバッジで示す（画像の解析が済むまでは出さない）
  modeBadge.hidden = features === null;
  modeBadge.textContent = manualCuts ? "手動編集" : "自動分割";
  modeBadge.classList.toggle("manual", manualCuts !== null);
  toolbar.classList.toggle("manual", manualCuts !== null);
  manualBar.hidden = manualCuts === null;
  undoButton.disabled = busy;
  revertButton.disabled = busy;
  previewHint.textContent = manualCuts
    ? "分割線: クリックで選ぶ / ドラッグで移動 / × で削除　選んだ線: ↑↓ か ▲▼ で 1px ずつ移動 / Esc で解除　画像: ダブルクリックで分割線を追加"
    : "分割線: クリックでその付近を切らない / ドラッグで移動 / × で削除　ドラッグした線: ↑↓ か ▲▼ で 1px ずつ移動 / Esc で解除　画像: ドラッグで切らない範囲を指定 / ダブルクリックで分割線を追加";
}

function setBusy(value: boolean): void {
  busy = value;
  exportButton.disabled = value || !segments.length;
  fileInput.disabled = value;
  updateControls();
}

function showProgress(phase: string, done: number, total: number): void {
  progress.hidden = false;
  progressPhase.textContent = phase;
  if (total > 0) {
    const pct = Math.round((done / total) * 100);
    progressBar.classList.remove("indeterminate");
    progressBar.style.width = `${pct}%`;
    progressPct.textContent = `${pct}%`;
  } else {
    progressBar.classList.add("indeterminate");
    progressBar.style.width = "";
    progressPct.textContent = "";
  }
}

function hideProgress(): void {
  progress.hidden = true;
}

function setMessage(text: string, kind: "error" | "warn" | "" = ""): void {
  message.textContent = text;
  message.className = `message ${kind}`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

setupPwa();

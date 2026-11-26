import { Chess } from "./vendor/chess.js";
import { initNavigation, navigateTo } from "./navigation.js";

const $ = (id) => document.getElementById(id);
const files = ["a", "b", "c", "d", "e", "f", "g", "h"];
const palette = ["K", "Q", "R", "B", "N", "P"];
const initialFen = new Chess().fen();
let game = new Chess();
let baseFen = initialFen;
let profile = "brilliant";
let flipped = false;
let selectedSquare = null;
let legalTargets = [];
let lastMove = null;
let moveHistory = [];
let historyCursor = 0;
let analysis = null;
let analysisRequestId = 0;
let selectedLine = 0;
let selectedLineSource = "cpu";
let arrowOffset = 0;
let arrowBatchSize = 1;
let editorMode = false;
let editorSquares = {};
let editorPiece = "wP";
let eraserMode = false;
let editorDragSource = null;
let duelActive = false;
let duelTimeout = null;
let duelSessionId = 0;
const duelProfiles = { w: "patricia", b: "monster" };
let humanizeActive = false;
let humanizeSide = "w";
let humanizeTimeout = null;
let humanizeSessionId = 0;
let analysisTimer = null;
let toastTimer = null;

const pieceSrc = (piece) => "/pieces/" + piece + ".svg";
const currentFen = () => game.fen();
const squareName = (file, rank) => files[file] + (8 - rank);
const boardCoords = (square) => {
  const file = files.indexOf(square[0]),
    rank = 8 - Number(square[1]);
  return flipped ? { x: 7 - file, y: 7 - rank } : { x: file, y: rank };
};
const pieceCount = () => Object.keys(editorSquares).length;

const profileDetails = {
  patricia: {
    name: "Patricia",
    image: "/assets/patricia.jpg",
    description:
      "Joga por iniciativa, pressão constante e ataques ao rei. Prefere posições dinâmicas e oportunidades de sacrifício.",
  },
  brilliant: {
    name: "Mr. Brilliant",
    image: "/assets/MrB.jpg",
    description:
      "Procura combinações criativas, recursos táticos e lances inesperados sem abandonar a precisão.",
  },
  monster: {
    name: "Monster",
    image: "/assets/monster.png",
    description:
      "Oferece material como isca, cria tentações e procura recursos escondidos para surpreender quem aceita a captura.",
  },
};

function syncProfilePresentation() {
  const details = profileDetails[profile];
  document.querySelectorAll("[data-profile]").forEach((button) => {
    button.classList.toggle("selected", button.dataset.profile === profile);
    button.setAttribute("aria-pressed", String(button.dataset.profile === profile));
  });
  $("playProfileDetail").querySelector("strong").textContent = details.name;
  $("playProfileDetail").querySelector("p").textContent = details.description;
  $("playProfileDetail").querySelector(".detail-orb").textContent =
    profile === "monster" ? "♜" : profile === "patricia" ? "♛" : "✦";
}

function syncDuelPresentation() {
  for (const [side, prefix] of [
    ["w", "White"],
    ["b", "Black"],
  ]) {
    const details = profileDetails[duelProfiles[side]];
    $("duel" + prefix + "Profile").value = duelProfiles[side];
    $("duel" + prefix + "Avatar").src = details.image;
    $("duel" + prefix + "Avatar").alt = details.name;
    $("duel" + prefix + "Name").textContent = details.name;
    $("duel" + prefix + "Profile").disabled = duelActive;
  }
}

function showToast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}
function invalidateAnalysis() {
  analysisRequestId++;
  const button = $("analyzeButton");
  button.disabled = false;
  button.querySelector("strong").textContent = "Analisar posição";
}
function clearArrows() {
  $("arrowLayer")
    .querySelectorAll("line")
    .forEach((line) => line.remove());
}
function lineRootScore(line) {
  if (line?.mate !== null && line?.mate !== undefined)
    return line.mate > 0 ? 100000 - line.mate : -100000 - line.mate;
  return line?.personality_score_cp ?? line?.score_cp ?? 0;
}
function classifyCandidate(candidate, index = 0, lines = analysis?.lines) {
  const best = lines?.[0];
  const loss = Math.max(0, lineRootScore(best) - lineRootScore(candidate));
  if (profile === "brilliant" && (candidate?.personality_bonus || 0) >= 28 && loss <= 25)
    return { key: "brilliant", label: "Brilhante", loss };
  if (profile === "monster" && (candidate?.personality_bonus || 0) >= 24 && loss <= 100)
    return { key: "monster", label: "Isca tática", loss };
  if (index === 0 && loss <= 5) return { key: "best", label: "Melhor lance", loss };
  if (loss <= 15) return { key: "excellent", label: "Excelente", loss };
  if (loss <= 40) return { key: "good", label: "Bom", loss };
  if (loss <= 80) return { key: "inaccuracy", label: "Imprecisão", loss };
  if (loss <= 180) return { key: "mistake", label: "Erro", loss };
  return { key: "blunder", label: "Erro grave", loss };
}
function renderPiece(piece, square, draggable = true) {
  const img = document.createElement("img");
  img.className = "piece";
  img.src = pieceSrc(piece.color + piece.type.toUpperCase());
  img.alt = (piece.color === "w" ? "Peça branca " : "Peça preta ") + piece.type;
  img.draggable = draggable;
  if (draggable) {
    img.addEventListener("dragstart", (event) => {
      event.dataTransfer.setData("text/plain", square);
      event.dataTransfer.effectAllowed = "move";
      selectedSquare = square;
    });
  }
  return img;
}
function renderBoard() {
  const board = $("board");
  board.innerHTML = "";
  const ranks = flipped ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
  const cols = flipped ? [...files].reverse() : files;
  ranks.forEach((rank, row) =>
    cols.forEach((file, col) => {
      const square = file + rank;
      const piece = game.get(square);
      const node = document.createElement("div");
      node.className = "square " + ((files.indexOf(file) + rank) % 2 === 0 ? "light" : "dark");
      node.dataset.square = square;
      node.setAttribute("role", "gridcell");
      if (lastMove && (lastMove.from === square || lastMove.to === square))
        node.classList.add("last-move");
      if (selectedSquare === square) node.classList.add("selected");
      if (legalTargets.includes(square))
        node.classList.add(piece ? "legal-capture" : "legal-target");
      if (piece) node.appendChild(renderPiece(piece, square));
      node.addEventListener("click", () => handleSquareClick(square));
      node.addEventListener("dragover", (event) => event.preventDefault());
      node.addEventListener("drop", (event) => {
        event.preventDefault();
        const from = event.dataTransfer.getData("text/plain");
        if (from) tryMove(from, square);
      });
      board.appendChild(node);
    }),
  );
  $("rankLabels").innerHTML = ranks.map((rank) => "<span>" + rank + "</span>").join("");
  $("fileLabels").innerHTML = cols.map((file) => "<span>" + file + "</span>").join("");
  $("turnLabel").textContent = game.turn() === "w" ? "Brancas jogam" : "Pretas jogam";
  $("turnDot").style.background = game.turn() === "w" ? "#f4f5ef" : "#303a32";
  $("positionLabel").textContent = game.history().length ? "PARTIDA EM ANDAMENTO" : "POSIÇÃO ATUAL";
  $("moveCounter").textContent = moveHistory.length + " LANCES";
  $("blackMeta").textContent = game.isCheckmate()
    ? "Xeque-mate"
    : game.isCheck()
      ? "Em xeque"
      : game.isGameOver()
        ? "Partida encerrada"
        : "Peças pretas";
  $("movePlyLabel").textContent = historyCursor + " / " + moveHistory.length;
  $("fenInput").value = currentFen();
  $("firstMoveButton").disabled = historyCursor === 0;
  $("prevMoveButton").disabled = historyCursor === 0;
  $("nextMoveButton").disabled = historyCursor >= moveHistory.length;
  $("lastMoveButton").disabled = historyCursor >= moveHistory.length;
  renderArrows();
}
function handleSquareClick(square) {
  if (editorMode) {
    editSquare(square);
    return;
  }
  if (selectedSquare && selectedSquare !== square && legalTargets.includes(square)) {
    tryMove(selectedSquare, square);
    return;
  }
  const piece = game.get(square);
  if (piece && piece.color === game.turn()) {
    selectedSquare = square;
    legalTargets = game.moves({ square, verbose: true }).map((move) => move.to);
  } else {
    selectedSquare = null;
    legalTargets = [];
  }
  renderBoard();
}
function tryMove(from, to, promotion = "q", byEngine = false) {
  if (humanizeActive && game.turn() === humanizeSide && !byEngine) {
    showToast("A IA está pensando neste lance.");
    return;
  }
  try {
    const move = game.move({ from, to, promotion });
    if (!move) return;
    invalidateAnalysis();
    lastMove = { from: move.from, to: move.to };
    moveHistory = game.history({ verbose: true });
    historyCursor = moveHistory.length;
    arrowOffset = 0;
    selectedSquare = null;
    legalTargets = [];
    analysis = null;
    clearAnalysis();
    renderBoard();
    renderHistory();
    if (duelActive) {
      duelTimeout = setTimeout(() => duelStep(), 230);
    } else if (humanizeActive) {
      if (game.isGameOver()) {
        stopHumanize();
        showToast(game.isCheckmate() ? "Xeque-mate! Partida encerrada." : "Partida encerrada.");
      } else if (game.turn() === humanizeSide) {
        scheduleHumanize(350);
      } else {
        clearTimeout(analysisTimer);
        analysisTimer = setTimeout(() => requestAnalysis(), 140);
      }
    } else {
      clearTimeout(analysisTimer);
      analysisTimer = setTimeout(() => requestAnalysis(), 160);
    }
  } catch (_) {
    selectedSquare = null;
    legalTargets = [];
    renderBoard();
  }
}
function renderHistory() {
  const container = $("moveHistory");
  $("historyCount").textContent = moveHistory.length + " PLY";
  $("movePlyLabel").textContent = historyCursor + " / " + moveHistory.length;
  container.innerHTML = "";
  if (!moveHistory.length) {
    const empty = document.createElement("div");
    empty.className = "empty-history";
    empty.textContent = "Faça um lance para começar a partida.";
    container.appendChild(empty);
    return;
  }
  const groups = [];
  moveHistory.forEach((move, index) => {
    const number = move.moveNumber || Math.floor(index / 2) + 1;
    let group = groups[groups.length - 1];
    if (!group || group.number !== number) {
      group = { number, moves: [] };
      groups.push(group);
    }
    group.moves.push({ move, index });
  });
  for (const group of groups) {
    const pair = document.createElement("span");
    pair.className = "move-pair";
    const number = document.createElement("span");
    number.className = "move-number";
    number.textContent = group.number + ".";
    pair.appendChild(number);
    for (const item of group.moves) {
      const button = document.createElement("button");
      button.className = "history-move" + (historyCursor === item.index + 1 ? " active" : "");
      button.textContent = item.move.san;
      button.addEventListener("click", () => jumpToPly(item.index + 1));
      pair.appendChild(button);
    }
    container.appendChild(pair);
  }
}
function jumpToPly(ply) {
  stopDuel();
  stopHumanize();
  invalidateAnalysis();
  const next = new Chess(baseFen);
  for (const move of moveHistory.slice(0, ply)) next.move(move);
  game = next;
  historyCursor = ply;
  arrowOffset = 0;
  const previous = moveHistory[ply - 1];
  lastMove = previous ? { from: previous.from, to: previous.to } : null;
  selectedSquare = null;
  legalTargets = [];
  analysis = null;
  clearAnalysis();
  renderBoard();
  renderHistory();
  requestAnalysis();
}
function renderArrows() {
  const svg = $("arrowLayer");
  clearArrows();
  const activeLines = selectedLineSource === "gpu" ? analysis?.gpu_lines : analysis?.lines;
  if (!analysis || !activeLines?.length || editorMode) {
    $("arrowPlyLabel").textContent = "0 / 0";
    $("prevArrowButton").disabled = true;
    $("nextArrowButton").disabled = true;
    return;
  }
  const candidate = activeLines[selectedLine] || activeLines[0];
  const quality = classifyCandidate(candidate, selectedLine, activeLines);
  // A PV alternates colors. Keep only the moves belonging to the side that
  // is to move in the current position (plies 0, 2, 4, ...).
  const sideMoves = (candidate?.pv || []).filter((_, index) => index % 2 === 0);
  const visibleMoves = sideMoves.slice(arrowOffset, arrowOffset + arrowBatchSize);
  visibleMoves.forEach((uci, visibleIndex) => {
    const index = arrowOffset + visibleIndex;
    if (!uci || uci.length < 4) return;
    const from = boardCoords(uci.slice(0, 2));
    const to = boardCoords(uci.slice(2, 4));
    const dx = to.x - from.x,
      dy = to.y - from.y;
    const length = Math.hypot(dx, dy) || 1;
    const insetStart = index === 0 ? 0.16 : 0.2;
    const insetEnd = 0.26;
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", from.x + 0.5 + (dx / length) * insetStart);
    line.setAttribute("y1", from.y + 0.5 + (dy / length) * insetStart);
    line.setAttribute("x2", to.x + 0.5 - (dx / length) * insetEnd);
    line.setAttribute("y2", to.y + 0.5 - (dy / length) * insetEnd);
    line.setAttribute("class", "quality-" + quality.key);
    line.setAttribute(
      "marker-end",
      "url(#arrow" + quality.key[0].toUpperCase() + quality.key.slice(1) + ")",
    );
    line.setAttribute("data-ply", String(index + 1));
    line.setAttribute(
      "title",
      index === 0
        ? quality.label + " · primeiro lance da linha candidata"
        : "Continuação prevista · linha classificada como " + quality.label.toLowerCase(),
    );
    line.style.opacity = String(Math.max(0.72, 0.98 - visibleIndex * 0.08));
    line.style.strokeWidth = visibleIndex === 0 ? ".15" : ".12";
    svg.appendChild(line);
  });
  const total = sideMoves.length;
  const shownStart = total ? Math.min(arrowOffset + 1, total) : 0;
  const shownEnd = Math.min(arrowOffset + visibleMoves.length, total);
  $("arrowPlyLabel").textContent = total ? shownStart + "–" + shownEnd + " / " + total : "0 / 0";
  $("prevArrowButton").disabled = arrowOffset <= 0;
  $("nextArrowButton").disabled = arrowOffset + arrowBatchSize >= total;
}
function clearAnalysis() {
  selectedLineSource = "cpu";
  $("analysisContent").classList.add("hidden");
  $("analysisPlaceholder").classList.remove("hidden");
  $("analysisPlaceholder").querySelector("strong").textContent = "Pronto para analisar";
  $("analysisPlaceholder").querySelector("p").textContent =
    "A engine calcula a melhor continuação e mostra os lances previstos para os dois lados.";
  $("analysisTime").textContent = "—";
  $("evalSummaryScore").textContent = "—";
  $("evalVerdict").textContent = "Aguardando análise";
  $("evalDepth").textContent = "Stockfish pronto";
  $("evalText").textContent = "0.0";
  $("evalWhite").style.height = "50%";
  $("evalBlack").style.height = "50%";
  $("gpuStatus").textContent = "Aguardando análise";
  $("gpuCandidateList").innerHTML =
    '<div class="gpu-empty">As sugestões neurais aparecerão aqui após a análise.</div>';
  renderArrows();
}
function setProfile(next, analyze = true) {
  if (profile !== next) {
    invalidateAnalysis();
    profile = next;
    $("patriciaProfile").classList.toggle("selected", profile === "patricia");
    $("brilliantProfile").classList.toggle("selected", profile === "brilliant");
    $("monsterProfile").classList.toggle("selected", profile === "monster");
    syncProfilePresentation();
    if (analyze && !duelActive && !editorMode) {
      if (humanizeActive && game.turn() === humanizeSide) scheduleHumanize(180);
      else requestAnalysis();
    }
  }
}

function updateHumanizeUI() {
  const card = $("humanizeCard");
  const button = $("humanizeButton");
  card.classList.toggle("active", humanizeActive);
  button.setAttribute("aria-pressed", String(humanizeActive));
  button.innerHTML = humanizeActive
    ? "Encerrar Humanize <span>Ⅱ</span>"
    : "Jogar contra a IA <span>→</span>";
  const sideName = humanizeSide === "w" ? "brancas" : "pretas";
  const profileName = getProfileName(profile);
  $("humanizeStatus").textContent = humanizeActive
    ? profileName + " está controlando as " + sideName
    : "Você joga contra " + profileName;
  $("humanizeSideLabel").textContent =
    "A IA controla as " + sideName + " (parte inferior após o flip).";
}

function getProfileName(value = profile) {
  return value === "patricia" ? "Patricia" : value === "monster" ? "Monster" : "Mr. Brilliant";
}

function scheduleHumanize(delay = 260) {
  if (!humanizeActive || game.turn() !== humanizeSide || game.isGameOver()) return;
  clearTimeout(humanizeTimeout);
  humanizeTimeout = setTimeout(() => humanizeStep(), delay);
}

function stopHumanize() {
  humanizeSessionId++;
  humanizeActive = false;
  clearTimeout(humanizeTimeout);
  humanizeTimeout = null;
  updateHumanizeUI();
}

function startHumanize() {
  if (humanizeActive) {
    stopHumanize();
    showToast("Humanize encerrado.");
    requestAnalysis();
    return;
  }
  if (game.isGameOver()) {
    showToast("A partida terminou. Reinicie ou carregue outra posição para usar Humanize.");
    return;
  }
  stopDuel();
  humanizeSessionId++;
  humanizeActive = true;
  humanizeSide = flipped ? "b" : "w";
  updateHumanizeUI();
  showToast("Humanize ativo: a IA joga pelas peças de baixo.");
  if (game.turn() === humanizeSide) scheduleHumanize(350);
  else requestAnalysis();
}

function syncHumanizeOrientation() {
  if (!humanizeActive) return;
  humanizeSide = flipped ? "b" : "w";
  humanizeSessionId++;
  clearTimeout(humanizeTimeout);
  updateHumanizeUI();
  if (game.turn() === humanizeSide) scheduleHumanize(350);
  else requestAnalysis();
}
function whiteScore(line, turn = game.turn()) {
  if (line?.mate !== null && line?.mate !== undefined)
    return turn === "w" ? (line.mate > 0 ? 10000 : -10000) : line.mate > 0 ? -10000 : 10000;
  const cp = line?.personality_score_cp ?? line?.score_cp ?? 0;
  return turn === "w" ? cp : -cp;
}
function scoreLabel(line, turn = game.turn()) {
  if (line?.mate !== null && line?.mate !== undefined) {
    const mate = turn === "w" ? line.mate : -line.mate;
    return mate > 0 ? "M" + mate : "−M" + Math.abs(mate);
  }
  const score = whiteScore(line, turn) / 100;
  return (score > 0 ? "+" : "") + score.toFixed(2);
}
function verdictLabel(score) {
  const abs = Math.abs(score) / 100;
  if (abs < 0.25) return "Posição equilibrada";
  const side = score > 0 ? "Brancas" : "Pretas";
  if (abs < 0.8) return side + " têm leve vantagem";
  if (abs < 1.8) return side + " estão melhores";
  if (abs < 3.5) return side + " têm grande vantagem";
  return side + " estão próximas da vitória";
}
function variationSan(fen, pv) {
  const position = new Chess(fen);
  const san = [];
  for (const uci of (pv || []).slice(0, 12)) {
    if (!uci || uci.length < 4) break;
    try {
      const move = position.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci[4] || "q",
      });
      if (!move) break;
      san.push({
        color: move.color,
        san: move.san,
        moveNumber: move.moveNumber,
      });
    } catch (_) {
      break;
    }
  }
  return san;
}
function renderAnalysis(data, renderedProfile = profile) {
  analysis = data;
  selectedLine = 0;
  selectedLineSource = "cpu";
  arrowOffset = 0;
  $("analysisPlaceholder").classList.add("hidden");
  $("analysisContent").classList.remove("hidden");
  $("analysisTime").textContent = data.elapsed_ms + " ms · CPU + GPU";
  $("gpuStatus").textContent =
    (data.gpu_status || "Lc0 não disponível") +
    (data.gpu_elapsed_ms != null ? " · " + data.gpu_elapsed_ms + " ms" : "");
  $("engineFootnote").innerHTML =
    "<span>●</span> " +
    (data.gpu_lines?.length
      ? "Stockfish CPU + Leela GPU ativos"
      : "Stockfish CPU ativo · GPU sem resposta");
  const line = data.lines[0];
  const cp = whiteScore(line);
  const normalized = Math.max(-8, Math.min(8, cp / 100));
  const whiteHeight = Math.max(6, Math.min(94, 50 + normalized * 5.5));
  $("evalWhite").style.height = whiteHeight + "%";
  $("evalBlack").style.height = 100 - whiteHeight + "%";
  $("evalText").textContent = scoreLabel(line);
  $("evalSummaryScore").textContent = scoreLabel(line);
  $("evalVerdict").textContent = verdictLabel(cp);
  $("evalDepth").textContent =
    "Profundidade " +
    data.depth +
    (data.strength_limited ? " · " + data.elo + " Elo" : " · força máxima");
  const san = variationSan(currentFen(), line?.pv || []);
  const white = san
    .filter((move) => move.color === "w")
    .slice(0, 5)
    .map((move) => move.moveNumber + "." + move.san);
  const black = san
    .filter((move) => move.color === "b")
    .slice(0, 5)
    .map((move) => move.moveNumber + "..." + move.san);
  $("whitePlanMoves").textContent = white.join("  ") || "—";
  $("blackPlanMoves").textContent = black.join("  ") || "—";
  $("whitePlanScore").textContent = game.turn() === "w" ? "A JOGAR" : "NA LINHA";
  $("blackPlanScore").textContent = game.turn() === "b" ? "A JOGAR" : "NA LINHA";
  const renderCandidate = (candidate, index, source, lines) => {
    const moves = variationSan(currentFen(), candidate.pv)
      .map((move) => move.moveNumber + (move.color === "w" ? "." : "...") + move.san)
      .slice(0, 8)
      .join(" ");
    const quality = classifyCandidate(candidate, index, lines);
    return (
      '<button class="candidate-row ' +
      (index === 0 ? "active" : "") +
      '" data-source="' +
      source +
      '" data-line="' +
      index +
      '"><span class="candidate-rank">' +
      String(index + 1).padStart(2, "0") +
      '</span><span class="candidate-moves">' +
      moves +
      '</span><span class="candidate-score">' +
      scoreLabel(candidate) +
      '</span><span class="candidate-quality quality-' +
      quality.key +
      '" title="Bônus heurístico: ' +
      (candidate.personality_bonus || 0) +
      " cp; diferença estimada " +
      quality.loss +
      ' cp">' +
      quality.label +
      "</span></button>"
    );
  };
  $("candidateList").innerHTML = data.lines
    .map((candidate, index) => renderCandidate(candidate, index, "cpu", data.lines))
    .join("");
  if (data.gpu_lines?.length) {
    $("gpuCandidateList").innerHTML = data.gpu_lines
      .map((candidate, index) => renderCandidate(candidate, index, "gpu", data.gpu_lines))
      .join("");
  } else {
    const empty = document.createElement("div");
    empty.className = "gpu-empty";
    empty.textContent = data.gpu_status || "A GPU não retornou linhas nesta posição.";
    $("gpuCandidateList").replaceChildren(empty);
  }
  document.querySelectorAll("[data-line][data-source]").forEach((button) =>
    button.addEventListener("click", () => {
      selectedLineSource = button.dataset.source;
      selectedLine = Number(button.dataset.line);
      arrowOffset = 0;
      document
        .querySelectorAll("[data-line][data-source]")
        .forEach((row) =>
          row.classList.toggle(
            "active",
            row.dataset.source === selectedLineSource && Number(row.dataset.line) === selectedLine,
          ),
        );
      renderArrows();
    }),
  );
  $("analysisDisclaimer").textContent =
    renderedProfile === "monster"
      ? "Monster destaca ofertas de material que parecem capturáveis, mas escondem recursos táticos na linha. “Isca tática” é um detector heurístico, não uma garantia de que o oponente cairá na armadilha. As avaliações de Stockfish e Leela são exibidas separadamente."
      : "As setas mostram somente as jogadas futuras do lado que está na vez. A cor classifica a linha candidata pela diferença de avaliação para a melhor alternativa — inclusive nas aberturas. “Brilhante” é um indicador heurístico do perfil, não um selo oficial de engine. As avaliações de Stockfish e Leela são exibidas separadamente.";
  renderArrows();
}
async function requestAnalysis(endpoint = "/api/analyze", requestedProfile = profile) {
  if (editorMode) return null;
  const requestId = ++analysisRequestId;
  const requestedFen = currentFen();
  analysis = null;
  selectedLine = 0;
  arrowOffset = 0;
  const button = $("analyzeButton");
  button.disabled = true;
  button.querySelector("strong").textContent = "Calculando...";
  $("analysisPlaceholder").classList.remove("hidden");
  $("analysisPlaceholder").querySelector("strong").textContent =
    getProfileName(requestedProfile) + " está explorando...";
  $("analysisPlaceholder").querySelector("p").textContent =
    "Stockfish calcula na CPU enquanto Leela avalia a posição na GPU. Linhas mais profundas podem levar alguns segundos.";
  $("analysisContent").classList.add("hidden");
  renderArrows();
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fen: requestedFen,
        profile: requestedProfile,
        depth: Number($("depthInput").value),
        elo: Number($("eloInput").value),
        multipv: Number($("multipvInput").value),
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Falha ao analisar posição.");
    if (
      requestId !== analysisRequestId ||
      requestedFen !== currentFen() ||
      (endpoint !== "/api/play" && requestedProfile !== profile)
    )
      return null;
    renderAnalysis(data, requestedProfile);
    return data;
  } catch (error) {
    if (requestId !== analysisRequestId) return null;
    $("analysisPlaceholder").classList.remove("hidden");
    $("analysisPlaceholder").querySelector("strong").textContent = "Não foi possível analisar";
    $("analysisPlaceholder").querySelector("p").textContent = error.message;
    showToast(error.message);
    return null;
  } finally {
    if (requestId === analysisRequestId) {
      button.disabled = false;
      button.querySelector("strong").textContent = "Analisar posição";
    }
  }
}
function enterEditor() {
  stopDuel();
  stopHumanize();
  invalidateAnalysis();
  editorMode = true;
  editorSquares = {};
  game.board().forEach((row, rank) =>
    row.forEach((piece, file) => {
      if (piece) editorSquares[files[file] + (8 - rank)] = piece.color + piece.type.toUpperCase();
    }),
  );
  $("editorTools").classList.remove("hidden");
  $("moveControls").classList.add("hidden");
  $("arrowControls").classList.add("hidden");
  $("moveHistory").classList.add("hidden");
  $("editorModeButton").classList.add("active");
  $("analysisModeButton").classList.remove("active");
  renderEditorPalette();
  renderEditorBoard();
  updateEditorSummary();
}
function renderEditorPalette() {
  for (const color of ["w", "b"]) {
    const target = $(color === "w" ? "whitePalette" : "blackPalette");
    target.innerHTML = palette
      .map((type) => {
        const piece = color + type;
        return (
          '<button class="palette-piece ' +
          (piece === editorPiece && !eraserMode ? "active" : "") +
          '" data-piece="' +
          piece +
          '" draggable="true" title="' +
          (color === "w" ? "Branca " : "Preta ") +
          type +
          '"><img src="' +
          pieceSrc(piece) +
          '" alt="' +
          piece +
          '"></button>'
        );
      })
      .join("");
    target.querySelectorAll("[data-piece]").forEach((button) => {
      button.addEventListener("click", () => {
        editorPiece = button.dataset.piece;
        eraserMode = false;
        $("eraseButton").classList.remove("active");
        renderEditorPalette();
      });
      button.addEventListener("dragstart", (event) => {
        event.dataTransfer.setData("application/x-rooklab-piece", button.dataset.piece);
        event.dataTransfer.effectAllowed = "copy";
      });
    });
  }
}
function renderEditorBoard() {
  const board = $("board");
  board.innerHTML = "";
  const ranks = flipped ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
  const cols = flipped ? [...files].reverse() : files;
  ranks.forEach((rank) =>
    cols.forEach((file) => {
      const square = file + rank;
      const piece = editorSquares[square];
      const node = document.createElement("div");
      node.className = "square " + ((files.indexOf(file) + rank) % 2 === 0 ? "light" : "dark");
      node.dataset.square = square;
      if (piece) {
        const img = document.createElement("img");
        img.className = "piece";
        img.src = pieceSrc(piece);
        img.alt = piece;
        img.draggable = true;
        img.addEventListener("dragstart", (event) => {
          editorDragSource = square;
          event.dataTransfer.setData("application/x-rooklab-square", square);
          event.dataTransfer.effectAllowed = "move";
        });
        node.appendChild(img);
      }
      node.addEventListener("click", () => editSquare(square));
      node.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        delete editorSquares[square];
        renderEditorBoard();
        updateEditorSummary();
      });
      node.addEventListener("dragover", (event) => event.preventDefault());
      node.addEventListener("drop", (event) => {
        event.preventDefault();
        const piece = event.dataTransfer.getData("application/x-rooklab-piece");
        const source = event.dataTransfer.getData("application/x-rooklab-square");
        if (piece) {
          editorSquares[square] = piece;
        } else if (source && source !== square && editorSquares[source]) {
          editorSquares[square] = editorSquares[source];
          delete editorSquares[source];
        }
        renderEditorBoard();
        updateEditorSummary();
      });
      board.appendChild(node);
    }),
  );
  $("rankLabels").innerHTML = ranks.map((rank) => "<span>" + rank + "</span>").join("");
  $("fileLabels").innerHTML = cols.map((file) => "<span>" + file + "</span>").join("");
  clearArrows();
  $("positionLabel").textContent = "EDITANDO POSIÇÃO";
  $("moveCounter").textContent = pieceCount() + " PEÇAS";
  $("fenInput").value = editorFen();
}
function editSquare(square) {
  if (!editorMode) return;
  if (eraserMode) delete editorSquares[square];
  else editorSquares[square] = editorPiece;
  renderEditorBoard();
  updateEditorSummary();
}
function editorFen() {
  const rows = [];
  for (let rank = 8; rank >= 1; rank--) {
    let row = "",
      empty = 0;
    for (const file of files) {
      const piece = editorSquares[file + rank];
      if (!piece) {
        empty++;
        continue;
      }
      if (empty) {
        row += empty;
        empty = 0;
      }
      row += piece[0] === "w" ? piece[1] : piece[1].toLowerCase();
    }
    if (empty) row += empty;
    rows.push(row);
  }
  return rows.join("/") + " " + $("editorTurn").value + " - - 0 1";
}
function validateEditor() {
  const values = Object.entries(editorSquares);
  const whiteKings = values.filter(([, piece]) => piece === "wK").length;
  const blackKings = values.filter(([, piece]) => piece === "bK").length;
  if (whiteKings !== 1 || blackKings !== 1)
    return {
      ok: false,
      message: "Adicione exatamente um rei branco e um rei preto.",
    };
  if (
    values.some(
      ([square, piece]) => piece[1] === "P" && (square.endsWith("1") || square.endsWith("8")),
    )
  )
    return {
      ok: false,
      message: "Peões não podem ficar na primeira ou oitava fileira.",
    };
  try {
    new Chess(editorFen());
    return {
      ok: true,
      message: "Posição válida · " + values.length + " peças",
    };
  } catch (error) {
    return {
      ok: false,
      message: "Posição inválida: " + (error.message || "verifique xeques e reis."),
    };
  }
}
function updateEditorSummary() {
  const result = validateEditor();
  $("fenInput").value = editorFen();
  $("editorPieceCount").textContent =
    pieceCount() + (pieceCount() === 1 ? " peça no tabuleiro" : " peças no tabuleiro");
  $("editorValidation").textContent = result.message;
  $("editorTools").querySelector(".editor-summary").classList.toggle("invalid", !result.ok);
  $("applyPositionButton").disabled = !result.ok;
}
function applyEditor() {
  const validation = validateEditor();
  if (!validation.ok) {
    showToast(validation.message);
    return;
  }
  try {
    const fen = editorFen();
    game = new Chess(fen);
    baseFen = fen;
    moveHistory = [];
    historyCursor = 0;
    lastMove = null;
    analysis = null;
    editorMode = false;
    selectedSquare = null;
    legalTargets = [];
    $("editorTools").classList.add("hidden");
    $("moveControls").classList.remove("hidden");
    $("moveHistory").classList.remove("hidden");
    $("editorModeButton").classList.remove("active");
    $("analysisModeButton").classList.add("active");
    renderBoard();
    renderHistory();
    clearAnalysis();
    showToast("Posição aplicada. Iniciando análise.");
    requestAnalysis();
  } catch (error) {
    showToast("Não foi possível aplicar: " + error.message);
  }
}
function leaveEditor() {
  editorMode = false;
  $("editorTools").classList.add("hidden");
  $("moveControls").classList.remove("hidden");
  $("arrowControls").classList.remove("hidden");
  $("moveHistory").classList.remove("hidden");
  $("editorModeButton").classList.remove("active");
  $("analysisModeButton").classList.add("active");
  renderBoard();
}
function resetBoard() {
  invalidateAnalysis();
  stopDuel();
  stopHumanize();
  clearTimeout(analysisTimer);
  game = new Chess();
  baseFen = initialFen;
  moveHistory = [];
  historyCursor = 0;
  arrowOffset = 0;
  lastMove = null;
  analysis = null;
  selectedSquare = null;
  legalTargets = [];
  editorMode = false;
  leaveEditor();
  renderHistory();
  clearAnalysis();
}
function stopDuel() {
  duelSessionId++;
  duelActive = false;
  if (duelTimeout) {
    clearTimeout(duelTimeout);
    duelTimeout = null;
  }
  $("duelButton").innerHTML = "Assistir ao duelo <span>→</span>";
  syncDuelPresentation();
}
async function duelStep() {
  if (!duelActive) return;
  const sessionId = duelSessionId;
  if (game.isGameOver()) {
    stopDuel();
    showToast(game.isCheckmate() ? "Xeque-mate! Duelo encerrado." : "Duelo encerrado.");
    return;
  }
  const sideProfile = duelProfiles[game.turn()];
  const data = await requestAnalysis("/api/play", sideProfile);
  if (sessionId !== duelSessionId || !duelActive) return;
  if (!data || !data.best_move || data.best_move === "0000") {
    stopDuel();
    return;
  }
  tryMove(data.best_move.slice(0, 2), data.best_move.slice(2, 4), data.best_move[4] || "q");
}

async function humanizeStep() {
  if (!humanizeActive || game.turn() !== humanizeSide || game.isGameOver()) return;
  const sessionId = humanizeSessionId;
  const fen = currentFen();
  const profileAtStart = profile;
  $("humanizeStatus").textContent = getProfileName() + " está escolhendo um lance…";
  try {
    const response = await fetch("/api/humanize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fen,
        profile: profileAtStart,
        depth: Number($("depthInput").value),
        elo: Number($("eloInput").value),
        multipv: 8,
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "A IA não conseguiu escolher um lance.");
    if (
      !humanizeActive ||
      sessionId !== humanizeSessionId ||
      fen !== currentFen() ||
      profileAtStart !== profile
    )
      return;
    if (!data.chosen_move || data.chosen_move === "0000")
      throw new Error("Não há lance legal disponível nesta posição.");
    renderAnalysis(data);
    const move = data.chosen_move;
    const rank = data.chosen_rank || 1;
    const candidateIndex = data.lines.findIndex((line) => line.rank === rank);
    if (candidateIndex >= 0) {
      selectedLineSource = "cpu";
      selectedLine = candidateIndex;
      document
        .querySelectorAll("[data-line][data-source]")
        .forEach((row) =>
          row.classList.toggle(
            "active",
            row.dataset.source === "cpu" && Number(row.dataset.line) === candidateIndex,
          ),
        );
      renderArrows();
    }
    tryMove(move.slice(0, 2), move.slice(2, 4), move[4] || "q", true);
    $("humanizeStatus").textContent =
      getProfileName() +
      " jogou a alternativa #" +
      rank +
      " pelas " +
      (humanizeSide === "w" ? "brancas" : "pretas");
  } catch (error) {
    if (sessionId !== humanizeSessionId) return;
    showToast(error.message);
    stopHumanize();
  }
}

function startDuel() {
  if (duelActive) {
    stopDuel();
    showToast("Duelo pausado.");
    return;
  }
  stopHumanize();
  resetBoard();
  duelSessionId++;
  duelActive = true;
  syncDuelPresentation();
  $("duelButton").innerHTML = "Pausar duelo <span>Ⅱ</span>";
  showToast(
    getProfileName(duelProfiles.w) +
      " (brancas) vs " +
      getProfileName(duelProfiles.b) +
      " (pretas).",
  );
  duelStep();
}
function updateRangeLabels() {
  $("depthValue").textContent = $("depthInput").value;
  $("eloValue").textContent = $("eloInput").value + " ELO";
}
async function checkHealth() {
  try {
    const response = await fetch("/api/health");
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (!data.engine_available) throw new Error();
    $("engine-pill").innerHTML = "<i></i> ONLINE";
    $("gpuStatus").textContent = data.gpu_engine_available
      ? "DirectML pronto · GPU na próxima análise"
      : "Lc0 não instalado";
    return true;
  } catch (_) {
    $("engine-pill").innerHTML = '<i style="background:#c46b5b"></i> OFFLINE';
    showToast("Stockfish não encontrado. Confira engines/stockfish.");
    return false;
  }
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast("Copiado.");
  } catch (_) {
    showToast(text);
  }
}
function loadFen() {
  try {
    const fen = $("fenInput").value.trim();
    const next = new Chess(fen);
    invalidateAnalysis();
    stopDuel();
    stopHumanize();
    game = next;
    baseFen = next.fen();
    moveHistory = [];
    historyCursor = 0;
    arrowOffset = 0;
    lastMove = null;
    selectedSquare = null;
    legalTargets = [];
    analysis = null;
    leaveEditor();
    renderBoard();
    renderHistory();
    clearAnalysis();
    navigateTo("analysis");
    requestAnalysis();
    showToast("FEN carregada.");
  } catch (error) {
    showToast("FEN inválida: " + error.message);
  }
}
function loadPgn() {
  try {
    const pgn = $("pgnInput").value.trim();
    if (!pgn) throw new Error("Cole uma partida PGN primeiro.");
    const next = new Chess();
    next.loadPgn(pgn);
    const headers = next.header();
    const startingFen = headers.FEN || initialFen;
    invalidateAnalysis();
    stopDuel();
    stopHumanize();
    game = next;
    baseFen = startingFen;
    moveHistory = next.history({ verbose: true });
    historyCursor = moveHistory.length;
    arrowOffset = 0;
    const previous = moveHistory[moveHistory.length - 1];
    lastMove = previous ? { from: previous.from, to: previous.to } : null;
    selectedSquare = null;
    legalTargets = [];
    analysis = null;
    leaveEditor();
    renderBoard();
    renderHistory();
    clearAnalysis();
    navigateTo("analysis");
    requestAnalysis();
    showToast("PGN carregado · " + moveHistory.length + " lances.");
  } catch (error) {
    showToast("PGN inválido: " + error.message);
  }
}

syncProfilePresentation();
initNavigation();

document.querySelectorAll("[data-profile]").forEach((button) => {
  button.addEventListener("click", () => setProfile(button.dataset.profile));
});
$("duelWhiteProfile").addEventListener("change", (event) => {
  duelProfiles.w = event.target.value;
  syncDuelPresentation();
});
$("duelBlackProfile").addEventListener("change", (event) => {
  duelProfiles.b = event.target.value;
  syncDuelPresentation();
});
$("analyzeButton").addEventListener("click", () => requestAnalysis());
$("humanizeButton").addEventListener("click", () => {
  navigateTo("analysis");
  startHumanize();
});
$("resetButton").addEventListener("click", () => {
  resetBoard();
  requestAnalysis();
});
$("flipButton").addEventListener("click", () => {
  flipped = !flipped;
  editorMode ? renderEditorBoard() : renderBoard();
  syncHumanizeOrientation();
});
$("analysisModeButton").addEventListener("click", () => {
  if (editorMode) {
    leaveEditor();
    requestAnalysis();
  }
});
$("editorModeButton").addEventListener("click", enterEditor);
$("editorTurn").addEventListener("change", updateEditorSummary);
$("eraseButton").addEventListener("click", () => {
  eraserMode = !eraserMode;
  $("eraseButton").classList.toggle("active", eraserMode);
  document
    .querySelectorAll(".palette-piece")
    .forEach((button) =>
      button.classList.toggle("active", !eraserMode && button.dataset.piece === editorPiece),
    );
});
$("clearBoardButton").addEventListener("click", () => {
  editorSquares = {};
  renderEditorBoard();
  updateEditorSummary();
});
$("applyPositionButton").addEventListener("click", applyEditor);
$("cancelEditorButton").addEventListener("click", () => {
  leaveEditor();
  requestAnalysis();
});
$("copyFenButton").addEventListener("click", () =>
  copyText(editorMode ? editorFen() : currentFen()),
);
$("copyFenFieldButton").addEventListener("click", () => copyText(currentFen()));
$("loadFenButton").addEventListener("click", loadFen);
$("loadPgnButton").addEventListener("click", loadPgn);
$("resetSettingsButton").addEventListener("click", () => {
  $("depthInput").value = 15;
  $("eloInput").value = 2400;
  $("multipvInput").value = 3;
  updateRangeLabels();
});
$("depthInput").addEventListener("input", updateRangeLabels);
$("eloInput").addEventListener("input", updateRangeLabels);
$("firstMoveButton").addEventListener("click", () => jumpToPly(0));
$("prevMoveButton").addEventListener("click", () => jumpToPly(Math.max(0, historyCursor - 1)));
$("nextMoveButton").addEventListener("click", () =>
  jumpToPly(Math.min(moveHistory.length, historyCursor + 1)),
);
$("lastMoveButton").addEventListener("click", () => jumpToPly(moveHistory.length));
$("arrowBatchSize").addEventListener("change", () => {
  arrowBatchSize = Number($("arrowBatchSize").value) === 3 ? 3 : 1;
  arrowOffset = 0;
  renderArrows();
});
$("prevArrowButton").addEventListener("click", () => {
  arrowOffset = Math.max(0, arrowOffset - arrowBatchSize);
  renderArrows();
});
$("nextArrowButton").addEventListener("click", () => {
  const activeLines = selectedLineSource === "gpu" ? analysis?.gpu_lines : analysis?.lines;
  const line = activeLines?.[selectedLine] || activeLines?.[0];
  const total = (line?.pv || []).filter((_, index) => index % 2 === 0).length;
  arrowOffset = Math.min(Math.max(0, total - 1), arrowOffset + arrowBatchSize);
  renderArrows();
});
$("duelButton").addEventListener("click", () => {
  navigateTo("analysis");
  startDuel();
});
$("helpButton").addEventListener("click", () => $("aboutModal").classList.remove("hidden"));
$("closeModal").addEventListener("click", () => $("aboutModal").classList.add("hidden"));
$("aboutModal").addEventListener("click", (event) => {
  if (event.target === $("aboutModal")) $("aboutModal").classList.add("hidden");
});
document.addEventListener("keydown", (event) => {
  if (
    event.key === "Enter" &&
    document.body.dataset.page === "analysis" &&
    !event.target.matches("input,select,button,textarea")
  )
    requestAnalysis();
  if (
    !event.target.matches("input,select,button,textarea") &&
    ["1", "2", "3"].includes(event.key)
  ) {
    navigateTo({ 1: "analysis", 2: "play", 3: "study" }[event.key]);
  }
  if (event.key === "Escape") $("aboutModal").classList.add("hidden");
});
updateRangeLabels();
updateHumanizeUI();
syncDuelPresentation();
renderBoard();
renderHistory();
checkHealth().then((available) => {
  if (available) requestAnalysis();
});

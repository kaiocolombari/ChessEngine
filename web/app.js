import { Chess } from "./vendor/chess.js";

const $ = (id) => document.getElementById(id);
const glyphs = { w: { k:"♔",q:"♕",r:"♖",b:"♗",n:"♘",p:"♙" }, b: { k:"♚",q:"♛",r:"♜",b:"♝",n:"♞",p:"♟" } };
const initialFen = new Chess().fen();
let game = new Chess();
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
let editorMode = false;
let editorSquares = {};
let editorPiece = "wP";
let eraserMode = false;
let duelActive = false;
let duelTimeout = null;
let duelSessionId = 0;
let toastTimer = null;

const files = ["a","b","c","d","e","f","g","h"];
const piecePalette = ["wK","wQ","wR","wB","wN","wP","bK","bQ","bR","bB","bN","bP"];

function showToast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2300);
}
function invalidateAnalysis() {
  analysisRequestId++;
  const button = $("analyzeButton");
  button.disabled = false;
  button.querySelector("strong").textContent = "Analisar posição";
}
function currentFen() { return game.fen(); }
function squareName(file, rank) { return files[file] + (8-rank); }
function boardCoords(square) {
  const file = files.indexOf(square[0]), rank = 8 - Number(square[1]);
  return flipped ? {x:7-file,y:7-rank} : {x:file,y:rank};
}
function renderBoard() {
  const board = $("board");
  board.innerHTML = "";
  const ranks = flipped ? [1,2,3,4,5,6,7,8] : [8,7,6,5,4,3,2,1];
  const cols = flipped ? [...files].reverse() : files;
  ranks.forEach((rank, r) => cols.forEach((file, c) => {
    const square = file + rank;
    const piece = game.get(square);
    const node = document.createElement("div");
    node.className = "square " + ((r+c)%2===0 ? "light" : "dark");
    node.dataset.square = square;
    node.setAttribute("role","gridcell");
    if (lastMove && (lastMove.from===square || lastMove.to===square)) node.classList.add("last-move");
    if (selectedSquare===square) node.classList.add("selected");
    if (legalTargets.includes(square)) node.classList.add(piece ? "legal-capture" : "legal-target");
    if (piece) {
      const span = document.createElement("span");
      span.className = "piece " + piece.color;
      span.textContent = glyphs[piece.color][piece.type];
      span.draggable = !editorMode;
      span.addEventListener("dragstart", (event) => {
        event.dataTransfer.setData("text/plain", square);
        selectedSquare = square;
      });
      node.appendChild(span);
    }
    node.addEventListener("click", () => handleSquareClick(square));
    node.addEventListener("dragover", (event) => event.preventDefault());
    node.addEventListener("drop", (event) => {
      event.preventDefault();
      const from = event.dataTransfer.getData("text/plain");
      if (from) tryMove(from, square);
    });
    board.appendChild(node);
  }));
  $("rankLabels").innerHTML = (flipped ? [1,2,3,4,5,6,7,8] : [8,7,6,5,4,3,2,1]).map(v=>"<span>"+v+"</span>").join("");
  $("fileLabels").innerHTML = (flipped ? [...files].reverse() : files).map(v=>"<span>"+v+"</span>").join("");
  $("turnLabel").textContent = game.turn()==="w" ? "Brancas jogam" : "Pretas jogam";
  $("turnDot").style.background = game.turn()==="w" ? "#e8eadc" : "#758779";
  $("positionLabel").textContent = game.history().length ? "PARTIDA EM ANDAMENTO" : "POSIÇÃO INICIAL";
  $("moveCounter").textContent = game.history().length + " PLY";
  $("blackMeta").textContent = game.isCheckmate() ? "Xeque-mate" : game.isCheck() ? "Em xeque" : "Pronto para jogar";
  renderArrows();
}
function handleSquareClick(square) {
  if (editorMode) { editSquare(square); return; }
  if (selectedSquare && selectedSquare !== square && legalTargets.includes(square)) {
    tryMove(selectedSquare, square);
    return;
  }
  const piece = game.get(square);
  if (piece && piece.color === game.turn()) {
    selectedSquare = square;
    legalTargets = game.moves({square, verbose:true}).map(move=>move.to);
  } else {
    selectedSquare = null;
    legalTargets = [];
  }
  renderBoard();
}
function tryMove(from, to, promotion = "q") {
  try {
    const move = game.move({from,to,promotion});
    if (!move) return;
    invalidateAnalysis();
    lastMove = {from:move.from,to:move.to};
    moveHistory = game.history({verbose:true});
    historyCursor = moveHistory.length;
    selectedSquare = null;
    legalTargets = [];
    analysis = null;
    clearAnalysis();
    renderBoard();
    renderHistory();
    if (duelActive) {
      const nextProfile = game.turn()==="w" ? "patricia" : "brilliant";
      setProfile(nextProfile);
      duelTimeout = setTimeout(() => duelStep(), 250);
    }
  } catch (_) { selectedSquare = null; legalTargets=[]; renderBoard(); }
}
function renderHistory() {
  const container = $("moveHistory");
  $("historyCount").textContent = moveHistory.length + " PLY";
  $("movePlyLabel").textContent = historyCursor + " / " + moveHistory.length;
  if (!moveHistory.length) { container.innerHTML = '<div class="empty-history">Faça um lance no tabuleiro para começar a partida.</div>'; return; }
  const pairs = [];
  for (let i=0;i<moveHistory.length;i+=2) {
    const white = moveHistory[i], black = moveHistory[i+1];
    pairs.push('<span class="move-pair"><span class="move-number">'+(Math.floor(i/2)+1)+'.</span><button class="history-move '+(historyCursor===i+1?'active':'')+'" data-ply="'+(i+1)+'">'+white.san+'</button>'+(black?'<button class="history-move '+(historyCursor===i+2?'active':'')+'" data-ply="'+(i+2)+'">'+black.san+'</button>':'')+'</span>');
  }
  container.innerHTML = pairs.join("");
  container.querySelectorAll("[data-ply]").forEach(button=>button.addEventListener("click",()=>jumpToPly(Number(button.dataset.ply))));
}
function jumpToPly(ply) {
  stopDuel();
  invalidateAnalysis();
  const next = new Chess();
  for (const move of moveHistory.slice(0,ply)) next.move(move);
  game = next;
  historyCursor = ply;
  const verbose = moveHistory[ply-1];
  lastMove = verbose ? {from:verbose.from,to:verbose.to} : null;
  selectedSquare=null; legalTargets=[];
  renderBoard(); renderHistory();
  analysis = null;
  clearAnalysis();
  requestAnalysis();
}
function renderArrows() {
  const svg = $("arrowLayer");
  svg.querySelectorAll("line").forEach(line=>line.remove());
  if (!analysis || !analysis.lines?.length) return;
  const line = analysis.lines[selectedLine] || analysis.lines[0];
  const first = line?.pv?.[0];
  if (!first || first.length < 4) return;
  const from = boardCoords(first.slice(0,2)), to = boardCoords(first.slice(2,4));
  const el = document.createElementNS("http://www.w3.org/2000/svg","line");
  el.setAttribute("x1",from.x+.5); el.setAttribute("y1",from.y+.5);
  el.setAttribute("x2",to.x+.5); el.setAttribute("y2",to.y+.5);
  el.setAttribute("marker-end","url(#arrowHead)");
  svg.appendChild(el);
}
function clearAnalysis() {
  $("analysisContent").classList.add("hidden");
  $("analysisPlaceholder").classList.remove("hidden");
  $("analysisPlaceholder").querySelector("strong").textContent = "O tabuleiro está à espera.";
  $("analysisPlaceholder").querySelector("p").textContent = "Escolha uma personalidade e inicie a análise para revelar as linhas de jogo.";
  $("analysisTime").textContent = "—";
  $("arrowLayer").querySelectorAll("line").forEach(line=>line.remove());
}
function setProfile(next) {
  if (profile !== next) invalidateAnalysis();
  profile = next;
  $("patriciaProfile").classList.toggle("selected",profile==="patricia");
  $("brilliantProfile").classList.toggle("selected",profile==="brilliant");
}
function scoreLabel(line) {
  if (line.mate !== null && line.mate !== undefined) return "M"+line.mate;
  const score = (line.personality_score_cp ?? line.score_cp ?? 0) / 100;
  return (score>0?"+":"") + score.toFixed(1);
}
function variationSan(fen, pv) {
  const position = new Chess(fen);
  const san = [];
  for (const uci of (pv||[]).slice(0,12)) {
    if (uci.length < 4) break;
    try {
      const move = position.move({from:uci.slice(0,2),to:uci.slice(2,4),promotion:uci[4]||"q"});
      if (!move) break;
      san.push({color:move.color,san:move.san});
    } catch (_) { break; }
  }
  return san;
}
function renderAnalysis(data) {
  analysis = data; selectedLine = 0;
  $("analysisPlaceholder").classList.add("hidden");
  $("analysisContent").classList.remove("hidden");
  $("analysisTime").textContent = data.elapsed_ms+" ms";
  const line = data.lines[0];
  const cp = line?.personality_score_cp ?? line?.score_cp ?? 0;
  const whitePerspective = game.turn()==="w" ? cp : -cp;
  const normalized = Math.max(-8,Math.min(8,whitePerspective/100));
  const whiteWidth = Math.max(8,Math.min(92,50+normalized*5.2));
  $("evalWhite").style.width = whiteWidth+"%";
  $("evalBlack").style.width = (100-whiteWidth)+"%";
  $("evalText").textContent = scoreLabel(line);
  const san = variationSan(currentFen(),line?.pv||[]);
  const white = san.filter(m=>m.color==="w").slice(0,5).map(m=>m.san);
  const black = san.filter(m=>m.color==="b").slice(0,5).map(m=>m.san);
  $("whitePlanMoves").textContent = white.join("  ") || "—";
  $("blackPlanMoves").textContent = black.join("  ") || "—";
  $("whitePlanScore").textContent = game.turn()==="w" ? "A JOGAR" : "CONTINUAÇÃO";
  $("blackPlanScore").textContent = game.turn()==="b" ? "A JOGAR" : "CONTINUAÇÃO";
  $("candidateList").innerHTML = data.lines.map((candidate,index)=>{
    const moves = variationSan(currentFen(),candidate.pv).map(m=>m.san).slice(0,7).join(" ");
    return '<button class="candidate-row '+(index===0?'active':'')+'" data-line="'+index+'"><span class="candidate-rank">'+String(index+1).padStart(2,"0")+'</span><span class="candidate-moves">'+(moves||candidate.pv.join(" "))+'</span><span class="candidate-score">'+scoreLabel(candidate)+'</span></button>';
  }).join("");
  $("candidateList").querySelectorAll("[data-line]").forEach(button=>button.addEventListener("click",()=>{
    selectedLine=Number(button.dataset.line);
    $("candidateList").querySelectorAll(".candidate-row").forEach(row=>row.classList.toggle("active",Number(row.dataset.line)===selectedLine));
    renderArrows();
  }));
  $("analysisDisclaimer").textContent = profile==="brilliant" ? "Mr. Brilliant amplia o conjunto de candidatos e prioriza recursos táticos. A avaliação-base continua sendo do Stockfish." : "Patricia prioriza linhas forçantes, iniciativa e pressão, preservando a avaliação-base do Stockfish.";
  renderArrows();
}
async function requestAnalysis(endpoint="/api/analyze",requestedProfile=profile) {
  const requestId = ++analysisRequestId;
  const requestedFen = currentFen();
  const button = $("analyzeButton");
  button.disabled = true;
  button.querySelector("strong").textContent = "Calculando...";
  $("analysisPlaceholder").classList.remove("hidden");
  $("analysisPlaceholder").querySelector("strong").textContent = requestedProfile==="brilliant" ? "Mr. Brilliant está explorando..." : "Patricia está calculando...";
  $("analysisPlaceholder").querySelector("p").textContent = "Stockfish está avaliando candidatos localmente. Profundidade maior pode levar alguns segundos.";
  $("analysisContent").classList.add("hidden");
  try {
    const response = await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({fen:requestedFen,profile:requestedProfile,depth:Number($("depthInput").value),elo:Number($("eloInput").value),multipv:Number($("multipvInput").value)})});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error||"Falha ao analisar posição.");
    if (requestId !== analysisRequestId || requestedFen !== currentFen() || requestedProfile !== profile) return null;
    renderAnalysis(data);
    showToast(requestedProfile==="brilliant"?"Mr. Brilliant encontrou novas possibilidades.":"Patricia concluiu a análise.");
    return data;
  } catch(error) {
    if (requestId !== analysisRequestId) return null;
    $("analysisPlaceholder").classList.remove("hidden");
    $("analysisPlaceholder").querySelector("strong").textContent = "Não foi possível analisar.";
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
  invalidateAnalysis();
  editorMode = true;
  editorSquares = {};
  const board = game.board();
  board.forEach((row,r)=>row.forEach((piece,c)=>{if(piece) editorSquares[files[c]+(8-r)] = piece.color+piece.type.toUpperCase();}));
  $("editorTools").classList.remove("hidden");
  $("moveControls").classList.add("hidden");
  $("moveHistory").classList.add("hidden");
  $("editorModeButton").classList.add("active");
  $("analysisModeButton").classList.remove("active");
  $("editorPalette").innerHTML = piecePalette.map(piece=>'<button class="palette-piece '+(piece===editorPiece?'active':'')+'" data-piece="'+piece+'">'+glyphs[piece[0]][piece[1].toLowerCase()]+'</button>').join("");
  $("editorPalette").querySelectorAll("[data-piece]").forEach(button=>button.addEventListener("click",()=>{
    editorPiece=button.dataset.piece; eraserMode=false; $("eraseButton").classList.remove("active");
    $("editorPalette").querySelectorAll(".palette-piece").forEach(p=>p.classList.toggle("active",p.dataset.piece===editorPiece));
  }));
  renderEditorBoard();
}
function renderEditorBoard() {
  const board = $("board");
  board.innerHTML = "";
  const ranks = flipped ? [1,2,3,4,5,6,7,8] : [8,7,6,5,4,3,2,1];
  const cols = flipped ? [...files].reverse() : files;
  ranks.forEach((rank,r)=>cols.forEach((file,c)=>{
    const square=file+rank, piece=editorSquares[square], node=document.createElement("div");
    node.className="square "+((r+c)%2===0?"light":"dark");
    if(piece){const span=document.createElement("span");span.className="piece "+piece[0];span.textContent=glyphs[piece[0]][piece[1].toLowerCase()];node.appendChild(span);}
    node.addEventListener("click",()=>editSquare(square));
    board.appendChild(node);
  }));
  $("rankLabels").innerHTML=ranks.map(v=>"<span>"+v+"</span>").join("");
  $("fileLabels").innerHTML=cols.map(v=>"<span>"+v+"</span>").join("");
  $("arrowLayer").querySelectorAll("line").forEach(line=>line.remove());
  $("positionLabel").textContent="EDITANDO POSIÇÃO";
}
function editSquare(square) {
  if(!editorMode)return;
  if(eraserMode) delete editorSquares[square];
  else editorSquares[square]=editorPiece;
  renderEditorBoard();
}
function editorFen() {
  const rows=[];
  for(let rank=8;rank>=1;rank--){
    let row="",empty=0;
    for(const file of files){
      const piece=editorSquares[file+rank];
      if(!piece){empty++;continue;}
      if(empty){row+=empty;empty=0;}
      row+=piece[0]==="w"?piece[1].toUpperCase():piece[1].toLowerCase();
    }
    if(empty)row+=empty;
    rows.push(row);
  }
  return rows.join("/")+" "+$("editorTurn").value+" - - 0 1";
}
function applyEditor() {
  try {
    const next = new Chess(editorFen());
    game=next; moveHistory=[];historyCursor=0;lastMove=null;analysis=null;
    editorMode=false;selectedSquare=null;legalTargets=[];
    $("editorTools").classList.add("hidden");$("moveControls").classList.remove("hidden");$("moveHistory").classList.remove("hidden");
    $("editorModeButton").classList.remove("active");$("analysisModeButton").classList.add("active");
    renderBoard();renderHistory();clearAnalysis();showToast("Posição aplicada. Iniciando análise.");
    requestAnalysis();
  } catch(error) { showToast("Posição inválida: confira se os dois reis estão no tabuleiro e não estão em xeque simultaneamente."); }
}
function resetBoard() {
  invalidateAnalysis();
  stopDuel();game=new Chess();moveHistory=[];historyCursor=0;lastMove=null;analysis=null;selectedSquare=null;legalTargets=[];editorMode=false;
  $("editorTools").classList.add("hidden");$("moveControls").classList.remove("hidden");$("moveHistory").classList.remove("hidden");
  $("editorModeButton").classList.remove("active");$("analysisModeButton").classList.add("active");
  renderBoard();renderHistory();clearAnalysis();
}
function stopDuel() {
  duelSessionId++;
  duelActive=false;
  if(duelTimeout){clearTimeout(duelTimeout);duelTimeout=null;}
  $("duelButton").innerHTML="Patricia vs Mr. Brilliant <span>→</span>";
}
async function duelStep() {
  if(!duelActive)return;
  const sessionId=duelSessionId;
  if(game.isGameOver()){stopDuel();showToast(game.isCheckmate()?"Xeque-mate! Duelo encerrado.":"Duelo encerrado.");return;}
  const sideProfile=game.turn()==="w"?"patricia":"brilliant";
  setProfile(sideProfile);
  const data=await requestAnalysis("/api/play",sideProfile);
  if(sessionId!==duelSessionId||!duelActive)return;
  if(!data){stopDuel();return;}
  const uci=data.best_move;
  if(!uci||uci==="0000"){stopDuel();return;}
  tryMove(uci.slice(0,2),uci.slice(2,4),uci[4]||"q");
}
function startDuel() {
  if(duelActive){stopDuel();showToast("Duelo pausado.");return;}
  resetBoard();
  duelSessionId++;
  duelActive=true;
  $("duelButton").innerHTML="Pausar duelo <span>Ⅱ</span>";
  showToast("Patricia (brancas) vs Mr. Brilliant (pretas).");
  duelStep();
}
function updateRangeLabels() {
  $("depthValue").textContent=$("depthInput").value;
  $("eloValue").textContent=$("eloInput").value+" ELO";
}
async function checkHealth() {
  try {
    const response=await fetch("/api/health");
    if(!response.ok)throw new Error();
    const data=await response.json();
    if(!data.engine_available)throw new Error();
  } catch (_) {
    document.querySelector(".engine-pill").innerHTML='<i style="background:#df927f"></i> OFFLINE';
    showToast("Stockfish não encontrado. Confira engines/stockfish.");
  }
}

$("patriciaProfile").addEventListener("click",()=>setProfile("patricia"));
$("brilliantProfile").addEventListener("click",()=>setProfile("brilliant"));
$("analyzeButton").addEventListener("click",()=>requestAnalysis());
$("resetButton").addEventListener("click",resetBoard);
$("flipButton").addEventListener("click",()=>{flipped=!flipped;renderBoard();if(editorMode)renderEditorBoard();});
$("analysisModeButton").addEventListener("click",()=>{editorMode=false;$("editorTools").classList.add("hidden");$("moveControls").classList.remove("hidden");$("moveHistory").classList.remove("hidden");$("analysisModeButton").classList.add("active");$("editorModeButton").classList.remove("active");renderBoard();});
$("editorModeButton").addEventListener("click",enterEditor);
$("eraseButton").addEventListener("click",()=>{eraserMode=!eraserMode;$("eraseButton").classList.toggle("active",eraserMode);});
$("clearBoardButton").addEventListener("click",()=>{editorSquares={};renderEditorBoard();});
$("applyPositionButton").addEventListener("click",applyEditor);
$("copyFenButton").addEventListener("click",async()=>{const fen=editorMode?editorFen():currentFen();try{await navigator.clipboard.writeText(fen);showToast("FEN copiado.");}catch(_){showToast(fen);}});
$("resetSettingsButton").addEventListener("click",()=>{$("depthInput").value=15;$("eloInput").value=2400;$("multipvInput").value=4;updateRangeLabels();});
$("depthInput").addEventListener("input",updateRangeLabels);
$("eloInput").addEventListener("input",updateRangeLabels);
$("firstMoveButton").addEventListener("click",()=>jumpToPly(0));
$("prevMoveButton").addEventListener("click",()=>jumpToPly(Math.max(0,historyCursor-1)));
$("nextMoveButton").addEventListener("click",()=>jumpToPly(Math.min(moveHistory.length,historyCursor+1)));
$("lastMoveButton").addEventListener("click",()=>jumpToPly(moveHistory.length));
$("duelButton").addEventListener("click",startDuel);
$("helpButton").addEventListener("click",()=>$("aboutModal").classList.remove("hidden"));
$("closeModal").addEventListener("click",()=>$("aboutModal").classList.add("hidden"));
$("aboutModal").addEventListener("click",(event)=>{if(event.target===$("aboutModal"))$("aboutModal").classList.add("hidden");});
document.addEventListener("keydown",(event)=>{if(event.key==="Enter"&&!event.target.matches("input,select,button"))requestAnalysis();if(event.key==="Escape")$("aboutModal").classList.add("hidden");});
updateRangeLabels();renderBoard();renderHistory();checkHealth();

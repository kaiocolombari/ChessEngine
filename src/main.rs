use anyhow::{Context, Result, anyhow};
use axum::{
    Router,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Json},
    routing::{get, post},
};
use chess::{Board, ChessMove, MoveGen, Piece};
use serde::{Deserialize, Serialize};
use std::{
    env,
    hash::{Hash, Hasher},
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    str::FromStr,
    sync::Arc,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tower_http::{services::ServeDir, trace::TraceLayer};
use tracing::{error, info};

#[derive(Clone)]
struct AppState {
    engine_path: PathBuf,
    lc0_path: Option<PathBuf>,
    analysis_lock: Arc<tokio::sync::Semaphore>,
}

#[derive(Debug, Deserialize)]
struct AnalyzeRequest {
    fen: String,
    #[serde(default = "default_profile")]
    profile: String,
    #[serde(default = "default_depth")]
    depth: u8,
    #[serde(default = "default_elo")]
    elo: u16,
    #[serde(default = "default_multipv")]
    multipv: u8,
}

#[derive(Debug, Serialize)]
struct AnalysisResponse {
    engine: String,
    profile: String,
    depth: u8,
    elo: u16,
    strength_limited: bool,
    best_move: String,
    lines: Vec<AnalysisLine>,
    gpu_engine: Option<String>,
    gpu_status: String,
    gpu_lines: Vec<AnalysisLine>,
    gpu_elapsed_ms: Option<u128>,
    elapsed_ms: u128,
}

#[derive(Debug, Clone, Serialize)]
struct AnalysisLine {
    rank: usize,
    score_cp: Option<i32>,
    mate: Option<i32>,
    personality_bonus: i32,
    personality_score_cp: Option<i32>,
    pv: Vec<String>,
}

#[derive(Debug, Serialize)]
struct HealthResponse {
    status: &'static str,
    engine: &'static str,
    engine_available: bool,
    gpu_engine_available: bool,
}

fn default_profile() -> String {
    "brilliant".to_string()
}
fn default_depth() -> u8 {
    15
}
fn default_elo() -> u16 {
    2400
}
fn default_multipv() -> u8 {
    3
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(env::var("RUST_LOG").unwrap_or_else(|_| "info,tower_http=info".into()))
        .init();

    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let engine_path = resolve_engine(&root)?;
    info!("Using Stockfish engine at {}", engine_path.display());
    let lc0_path = resolve_lc0(&root);
    if let Some(path) = &lc0_path {
        info!("Leela Chess Zero GPU engine found at {}", path.display());
    } else {
        info!("Leela Chess Zero not installed; GPU analysis will be skipped");
    }

    let state = Arc::new(AppState {
        engine_path,
        lc0_path,
        analysis_lock: Arc::new(tokio::sync::Semaphore::new(1)),
    });
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/analyze", post(analyze))
        .route("/api/humanize", post(humanize))
        .route("/api/play", post(play))
        .nest_service("/assets", ServeDir::new(root.join("assets")))
        .fallback_service(ServeDir::new(root.join("web")).append_index_html_on_directories(true))
        .layer(TraceLayer::new_for_http())
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:8787").await?;
    info!("Chess studio ready at http://127.0.0.1:8787");
    axum::serve(listener, app).await?;
    Ok(())
}

fn resolve_engine(root: &Path) -> Result<PathBuf> {
    if let Ok(configured) = env::var("STOCKFISH_PATH") {
        let path = PathBuf::from(configured);
        if path.is_file() {
            return Ok(path);
        }
        return Err(anyhow!(
            "STOCKFISH_PATH points to a missing file: {}",
            path.display()
        ));
    }

    let bundled = root.join("engines").join("stockfish").join("stockfish.exe");
    if bundled.is_file() {
        return Ok(bundled);
    }

    if let Some(path) = env::var_os("PATH") {
        for directory in env::split_paths(&path) {
            let candidate = directory.join("stockfish.exe");
            if candidate.is_file() {
                return Ok(candidate);
            }
            let candidate = directory.join("stockfish");
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(anyhow!(
        "Stockfish was not found. Place it at engines/stockfish/stockfish.exe or set STOCKFISH_PATH."
    ))
}

fn resolve_lc0(root: &Path) -> Option<PathBuf> {
    if let Ok(configured) = env::var("LC0_PATH") {
        let path = PathBuf::from(configured);
        return path.is_file().then_some(path);
    }
    let bundled = root.join("engines").join("lc0").join("lc0.exe");
    bundled.is_file().then_some(bundled)
}

async fn health(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        engine: "Stockfish 19",
        engine_available: state.engine_path.is_file(),
        gpu_engine_available: state.lc0_path.as_ref().is_some_and(|path| path.is_file()),
    })
}

async fn analyze(
    State(state): State<Arc<AppState>>,
    Json(request): Json<AnalyzeRequest>,
) -> Result<Json<AnalysisResponse>, ApiError> {
    let permit = state
        .analysis_lock
        .clone()
        .acquire_owned()
        .await
        .map_err(|error| ApiError::internal(error.to_string()))?;
    let path = state.engine_path.clone();
    let lc0_path = state.lc0_path.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        // Position analysis should report the engine's real best move. Elo is
        // a playing-strength control, not an analysis-accuracy control.
        analyze_position(&path, lc0_path.as_deref(), request, false)
    })
    .await
    .map_err(|error| ApiError::internal(error.to_string()))?
    .map_err(|error| ApiError::internal(error.to_string()))?;
    Ok(Json(result))
}

async fn play(
    State(state): State<Arc<AppState>>,
    Json(request): Json<AnalyzeRequest>,
) -> Result<Json<AnalysisResponse>, ApiError> {
    let permit = state
        .analysis_lock
        .clone()
        .acquire_owned()
        .await
        .map_err(|error| ApiError::internal(error.to_string()))?;
    let path = state.engine_path.clone();
    let lc0_path = state.lc0_path.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        analyze_position(&path, lc0_path.as_deref(), request, true)
    })
    .await
    .map_err(|error| ApiError::internal(error.to_string()))?
    .map_err(|error| ApiError::internal(error.to_string()))?;
    Ok(Json(result))
}

#[derive(Debug, Serialize)]
struct HumanizeResponse {
    #[serde(flatten)]
    analysis: AnalysisResponse,
    chosen_move: String,
    chosen_rank: usize,
    human_note: String,
}

async fn humanize(
    State(state): State<Arc<AppState>>,
    Json(mut request): Json<AnalyzeRequest>,
) -> Result<Json<HumanizeResponse>, ApiError> {
    let permit = state
        .analysis_lock
        .clone()
        .acquire_owned()
        .await
        .map_err(|error| ApiError::internal(error.to_string()))?;
    let path = state.engine_path.clone();
    let lc0_path = state.lc0_path.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        // Humanize needs a broader candidate pool than the analysis panel displays.
        // Keep the candidate pool compact; Monster gets a slightly wider
        // tactical pool than the other profiles without forcing eight lines.
        let max_lines = if request.profile.eq_ignore_ascii_case("monster") { 6 } else { 4 };
        request.multipv = request.multipv.clamp(2, max_lines);
        let analysis = analyze_position(&path, lc0_path.as_deref(), request, false)?;
        let (chosen_move, chosen_rank) = choose_human_move(&analysis);
        let human_note = if analysis.profile == "monster" {
            "Monster procura ofertas de material e respostas táticas escondidas, sem aceitar perdas claramente refutadas.".into()
        } else {
            "Lance escolhido entre alternativas fortes para variar o estilo sem jogar aleatoriamente.".into()
        };
        Ok::<_, anyhow::Error>(HumanizeResponse {
            analysis,
            chosen_move,
            chosen_rank,
            human_note,
        })
    })
    .await
    .map_err(|error| ApiError::internal(error.to_string()))?
    .map_err(|error| ApiError::internal(error.to_string()))?;
    Ok(Json(result))
}

fn choose_human_move(analysis: &AnalysisResponse) -> (String, usize) {
    let Some(best) = analysis.lines.first() else {
        return (analysis.best_move.clone(), 1);
    };
    let best_score = humanize_score(best);
    // Higher Elo narrows the acceptable deviation. Lower Elo permits more
    // natural alternatives, but still filters out clearly losing candidates.
    let tolerance = if analysis.profile == "monster" {
        28_i64 + (3190_i64 - i64::from(analysis.elo)) * 50 / 1690
    } else {
        18_i64 + (3190_i64 - i64::from(analysis.elo)) * 82 / 1690
    };
    let eligible: Vec<_> = analysis
        .lines
        .iter()
        .filter_map(|line| {
            let first = line.pv.first()?;
            let loss = (best_score - humanize_score(line)).max(0);
            (loss <= tolerance).then_some((line, loss, first))
        })
        .collect();
    if eligible.len() <= 1 {
        return (
            best.pv
                .first()
                .cloned()
                .unwrap_or_else(|| analysis.best_move.clone()),
            best.rank,
        );
    }

    // Weighted sampling favors the best move while allowing near-equal
    // alternatives to appear. A per-position/time seed avoids repetitive play.
    let weights: Vec<u64> = eligible
        .iter()
        .map(|(_, loss, _)| (100_000_u64 / (100 + (*loss as u64 * 4))).max(1))
        .collect();
    let total: u64 = weights.iter().sum();
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    analysis.best_move.hash(&mut hasher);
    analysis.elo.hash(&mut hasher);
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
        .hash(&mut hasher);
    let mut ticket = hasher.finish() % total.max(1);
    for (index, weight) in weights.iter().enumerate() {
        if ticket < *weight {
            let (line, _, first) = eligible[index];
            return (first.clone(), line.rank);
        }
        ticket -= *weight;
    }
    let (line, _, first) = eligible[0];
    (first.clone(), line.rank)
}

fn humanize_score(line: &AnalysisLine) -> i64 {
    if let Some(mate) = line.mate {
        if mate > 0 {
            100_000 - i64::from(mate)
        } else {
            -100_000 - i64::from(mate)
        }
    } else {
        i64::from(
            line.personality_score_cp
                .or(line.score_cp)
                .unwrap_or(i32::MIN / 2),
        )
    }
}

fn analyze_position(
    engine_path: &Path,
    lc0_path: Option<&Path>,
    request: AnalyzeRequest,
    limit_strength: bool,
) -> Result<AnalysisResponse> {
    let started = Instant::now();
    let board = Board::from_str(&request.fen)
        .map_err(|error| anyhow!("Invalid FEN position: {error:?}"))?;
    let profile = match request.profile.to_ascii_lowercase().as_str() {
        "patricia" => "patricia",
        "monster" => "monster",
        _ => "brilliant",
    };
    let depth = request.depth.clamp(1, 30);
    let elo = request.elo.clamp(1500, 3190);
    let multipv = request.multipv.clamp(1, 8);

    // Monster needs a wider candidate pool to find sound-looking material
    // offers and tactical traps. Other profiles keep the requested budget.
    let search_depth = depth;
    let search_multipv = if profile == "monster" {
        multipv.max(4)
    } else {
        multipv
    };

    // CPU tactical search and GPU neural search run concurrently. GPU errors
    // are non-fatal: Stockfish remains the reliable fallback and baseline.
    let (output, gpu_result) = std::thread::scope(|scope| {
        let cpu = scope.spawn(|| {
            run_uci(
                engine_path,
                &request.fen,
                search_depth,
                elo,
                search_multipv,
                limit_strength,
            )
        });
        let gpu = lc0_path
            .map(|path| scope.spawn(|| run_lc0(path, &request.fen, multipv.min(4), search_depth)));
        let cpu_result = cpu
            .join()
            .map_err(|_| anyhow!("Stockfish worker panicked"))?;
        let gpu_result = gpu.map(|worker| {
            worker
                .join()
                .map_err(|_| "Lc0 worker panicked".to_string())
                .and_then(|result| result.map_err(|error| error.to_string()))
        });
        Ok::<_, anyhow::Error>((cpu_result?, gpu_result))
    })?;

    let mut lines = output.lines;
    let best_raw_score = lines
        .iter()
        .filter_map(|line| line.score_cp)
        .max()
        .unwrap_or(0);
    let gpu_consensus_moves: Vec<String> = gpu_result
        .as_ref()
        .and_then(|result| result.as_ref().ok())
        .map(|gpu| {
            gpu.lines
                .iter()
                .filter_map(|line| line.pv.first().cloned())
                .collect()
        })
        .unwrap_or_default();
    for line in &mut lines {
        let raw_bonus = personality_bonus(&board, &line.pv, profile);
        // Monster may re-rank sound candidates, but cannot turn a clear engine
        // blunder into an attractive "trap" through personality scoring.
        line.personality_bonus = if profile == "monster"
            && line
                .score_cp
                .is_some_and(|score| best_raw_score - score > 100)
        {
            0
        } else {
            raw_bonus
                + if profile == "monster"
                    && line
                        .pv
                        .first()
                        .is_some_and(|move_uci| gpu_consensus_moves.contains(move_uci))
                {
                    8
                } else {
                    0
                }
        };
        line.personality_score_cp = line
            .score_cp
            .map(|score| score.saturating_add(line.personality_bonus));
    }
    lines.sort_by(|a, b| {
        let score = |line: &AnalysisLine| {
            if let Some(mate) = line.mate {
                if mate > 0 {
                    100_000 - mate
                } else {
                    -100_000 - mate
                }
            } else {
                line.personality_score_cp
                    .or(line.score_cp)
                    .unwrap_or(i32::MIN)
            }
        };
        let a_score = score(a);
        let b_score = score(b);
        b_score.cmp(&a_score)
    });
    lines.truncate(multipv as usize);
    let best_move = lines
        .first()
        .and_then(|line| line.pv.first())
        .cloned()
        .unwrap_or(output.best_move);
    for (index, line) in lines.iter_mut().enumerate() {
        line.rank = index + 1;
    }

    let (gpu_lines, gpu_status, gpu_elapsed_ms) = match gpu_result {
        Some(Ok(gpu)) => {
            let count = gpu.lines.len();
            (
                gpu.lines,
                format!("GPU ativa · {count} linhas"),
                Some(gpu.elapsed_ms),
            )
        }
        Some(Err(error)) => (Vec::new(), format!("GPU indisponível · {error}"), None),
        None => (Vec::new(), "Lc0 não instalado".into(), None),
    };

    Ok(AnalysisResponse {
        engine: if gpu_lines.is_empty() {
            "Stockfish 19 · CPU".into()
        } else {
            "Stockfish 19 · CPU + Leela Chess Zero · GPU".into()
        },
        profile: profile.into(),
        depth: search_depth,
        elo,
        strength_limited: limit_strength,
        best_move,
        lines,
        gpu_engine: lc0_path.map(|_| "Leela Chess Zero v0.32.1 · ONNX DirectML".into()),
        gpu_status,
        gpu_lines,
        gpu_elapsed_ms,
        elapsed_ms: started.elapsed().as_millis(),
    })
}

struct UciOutput {
    best_move: String,
    lines: Vec<AnalysisLine>,
    elapsed_ms: u128,
}

fn run_uci(
    engine_path: &Path,
    fen: &str,
    depth: u8,
    elo: u16,
    multipv: u8,
    limit_strength: bool,
) -> Result<UciOutput> {
    let started = Instant::now();
    let mut child = Command::new(engine_path)
        .current_dir(engine_path.parent().unwrap_or_else(|| Path::new(".")))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("Could not start Stockfish at {}", engine_path.display()))?;

    let mut input = child.stdin.take().context("Stockfish stdin unavailable")?;
    let output = child
        .stdout
        .take()
        .context("Stockfish stdout unavailable")?;
    let mut reader = BufReader::new(output);

    writeln!(input, "uci")?;
    wait_for(&mut reader, "uciok")?;
    // Leave one logical processor free for Windows/UI responsiveness. Both
    // values can be overridden without recompiling the app.
    let available_threads = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(2);
    let default_threads = available_threads.saturating_sub(1).max(1);
    let threads = env::var("ROOKLAB_THREADS")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(default_threads)
        .clamp(1, available_threads.max(1));
    let hash_mb = env::var("ROOKLAB_HASH_MB")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(512)
        .clamp(16, 4096);
    writeln!(input, "setoption name Threads value {threads}")?;
    writeln!(input, "setoption name Hash value {hash_mb}")?;
    writeln!(
        input,
        "setoption name UCI_LimitStrength value {limit_strength}"
    )?;
    if limit_strength {
        writeln!(input, "setoption name UCI_Elo value {elo}")?;
    }
    writeln!(input, "setoption name MultiPV value {multipv}")?;
    writeln!(input, "isready")?;
    wait_for(&mut reader, "readyok")?;
    writeln!(input, "position fen {fen}")?;
    writeln!(input, "go depth {depth}")?;

    let mut parsed = std::collections::BTreeMap::<usize, AnalysisLine>::new();
    let mut best_move = String::from("0000");
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.starts_with("info ") {
            if let Some(info) = parse_info(trimmed) {
                parsed.insert(info.rank, info);
            }
        } else if trimmed.starts_with("bestmove ") {
            best_move = trimmed
                .split_whitespace()
                .nth(1)
                .unwrap_or("0000")
                .to_string();
            break;
        }
    }

    let _ = writeln!(input, "quit");
    drop(input);
    let _ = child.wait();

    if best_move == "0000" && parsed.is_empty() {
        return Err(anyhow!(
            "Stockfish returned no analysis. Check the position and engine binary."
        ));
    }

    Ok(UciOutput {
        best_move,
        lines: parsed.into_values().collect(),
        elapsed_ms: started.elapsed().as_millis(),
    })
}

fn run_lc0(engine_path: &Path, fen: &str, multipv: u8, depth: u8) -> Result<UciOutput> {
    let started = Instant::now();
    let weights = engine_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("791556.pb.gz");
    if !weights.is_file() {
        return Err(anyhow!(
            "Lc0 network weights not found: {}",
            weights.display()
        ));
    }

    let backend = env::var("ROOKLAB_LC0_BACKEND").unwrap_or_else(|_| "onnx-dml".into());
    let threads = env::var("ROOKLAB_LC0_THREADS")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, 8);
    let nodes = env::var("ROOKLAB_LC0_NODES")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or_else(|| (u64::from(depth) * 70).clamp(700, 3_000))
        .clamp(500, 100_000);

    let mut child = Command::new(engine_path)
        .current_dir(engine_path.parent().unwrap_or_else(|| Path::new(".")))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("Could not start Lc0 at {}", engine_path.display()))?;
    let mut input = child.stdin.take().context("Lc0 stdin unavailable")?;
    let output = child.stdout.take().context("Lc0 stdout unavailable")?;
    let mut reader = BufReader::new(output);

    writeln!(input, "uci")?;
    wait_for(&mut reader, "uciok")?;
    writeln!(input, "setoption name Backend value {backend}")?;
    writeln!(
        input,
        "setoption name WeightsFile value {}",
        weights.display()
    )?;
    writeln!(input, "setoption name Threads value {threads}")?;
    writeln!(input, "setoption name ScoreType value centipawn")?;
    writeln!(input, "setoption name MultiPV value {}", multipv.max(1))?;
    writeln!(input, "isready")?;
    wait_for(&mut reader, "readyok")?;
    writeln!(input, "position fen {fen}")?;
    writeln!(input, "go nodes {nodes}")?;

    let mut parsed = std::collections::BTreeMap::<usize, AnalysisLine>::new();
    let mut best_move = String::from("0000");
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.starts_with("info ") {
            if let Some(info) = parse_info(trimmed) {
                parsed.insert(info.rank, info);
            }
        } else if trimmed.starts_with("bestmove ") {
            best_move = trimmed
                .split_whitespace()
                .nth(1)
                .unwrap_or("0000")
                .to_string();
            break;
        }
    }

    let _ = writeln!(input, "quit");
    drop(input);
    let _ = child.wait();

    if best_move == "0000" && parsed.is_empty() {
        return Err(anyhow!("Lc0 returned no GPU analysis for this position"));
    }

    Ok(UciOutput {
        best_move,
        lines: parsed.into_values().collect(),
        elapsed_ms: started.elapsed().as_millis(),
    })
}

fn wait_for(reader: &mut BufReader<impl std::io::Read>, expected: &str) -> Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err(anyhow!("Engine ended before {expected}"));
        }
        if line.trim() == expected {
            return Ok(());
        }
    }
}

fn parse_info(line: &str) -> Option<AnalysisLine> {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let rank = token_value(&tokens, "multipv")
        .and_then(|v| v.parse().ok())
        .unwrap_or(1);
    let depth = token_value(&tokens, "depth")
        .and_then(|v| v.parse::<u8>().ok())
        .unwrap_or(0);
    if depth == 0 {
        return None;
    }
    let score_index = tokens.iter().position(|token| *token == "score")?;
    let score_kind = *tokens.get(score_index + 1)?;
    let score_value = tokens.get(score_index + 2)?.parse::<i32>().ok()?;
    let (score_cp, mate) = if score_kind == "cp" {
        (Some(score_value), None)
    } else if score_kind == "mate" {
        (None, Some(score_value))
    } else {
        return None;
    };
    let pv_index = tokens.iter().position(|token| *token == "pv")?;
    let pv = tokens[pv_index + 1..]
        .iter()
        .map(|token| token.to_string())
        .collect();
    Some(AnalysisLine {
        rank,
        score_cp,
        mate,
        personality_bonus: 0,
        personality_score_cp: score_cp,
        pv,
    })
}

fn token_value<'a>(tokens: &'a [&str], key: &str) -> Option<&'a str> {
    tokens
        .iter()
        .position(|token| *token == key)
        .and_then(|index| tokens.get(index + 1).copied())
}

fn personality_bonus(start: &Board, pv: &[String], profile: &str) -> i32 {
    if profile == "monster" {
        return monster_bonus(start, pv);
    }
    let mut board = *start;
    let focus_side = board.side_to_move();
    let mut bonus = 0_i32;
    for (index, uci) in pv.iter().take(6).enumerate() {
        let Ok(mv) = ChessMove::from_str(uci) else {
            break;
        };
        if !board.legal(mv) {
            break;
        }
        let moving_piece = board.piece_on(mv.get_source());
        let captured_piece = board.piece_on(mv.get_dest());
        let promotion = mv.get_promotion();
        let next = board.make_move_new(mv);
        let gives_check = next.checkers().popcnt() > 0;
        let is_capture = captured_piece.is_some()
            || (moving_piece == Some(Piece::Pawn)
                && mv.get_source().get_file() != mv.get_dest().get_file());
        let is_promotion = promotion.is_some();

        let ply_weight = if index < 2 { 2 } else { 1 };
        if board.side_to_move() == focus_side && profile == "patricia" {
            if is_capture {
                bonus += 9 * ply_weight;
            }
            if gives_check {
                bonus += 13 * ply_weight;
            }
            if is_promotion {
                bonus += 18;
            }
        } else if board.side_to_move() == focus_side {
            if gives_check {
                bonus += 12 * ply_weight;
            }
            if is_capture {
                bonus += 8 * ply_weight;
            }
            if promotion == Some(Piece::Knight) {
                bonus += 24;
            }
            if is_promotion {
                bonus += 12;
            }
            // Reward forcing sequences more than quiet moves, but cap their influence below.
            if is_capture && gives_check {
                bonus += 10 * ply_weight;
            }
        }
        board = next;
    }
    bonus.clamp(0, if profile == "patricia" { 48 } else { 56 })
}

fn monster_bonus(start: &Board, pv: &[String]) -> i32 {
    let Some(first_uci) = pv.first() else {
        return 0;
    };
    let Ok(first_move) = ChessMove::from_str(first_uci) else {
        return 0;
    };
    if !start.legal(first_move) {
        return 0;
    }
    let after_offer = start.make_move_new(first_move);
    let opponent_reply = pv.get(1).and_then(|uci| ChessMove::from_str(uci).ok());
    let mut best_bait_bonus = 0;

    // Inspect every legal capture available to the opponent after the offer,
    // not just the piece that moved. A tempting capture is a signal only when
    // the principal variation declines it and a forcing resource exists.
    for capture in MoveGen::new_legal(&after_offer) {
        let Some(offered_piece) = after_offer.piece_on(capture.get_dest()) else {
            continue;
        };
        if opponent_reply.is_some_and(|reply| reply.get_dest() == capture.get_dest()) {
            continue;
        }

        // Check whether accepting this offer leaves a forcing tactical reply.
        // This is a motif detector, not a substitute for the engine's evaluation.
        let after_capture = after_offer.make_move_new(capture);
        let tactical_reply = MoveGen::new_legal(&after_capture).any(|counter| {
            let captured_value = after_capture
                .piece_on(counter.get_dest())
                .map(piece_value)
                .unwrap_or(0);
            let next = after_capture.make_move_new(counter);
            next.checkers().popcnt() > 0 || captured_value >= 300
        });
        if !tactical_reply {
            continue;
        }

        let material_weight = match offered_piece {
            Piece::Pawn => 5,
            Piece::Knight | Piece::Bishop => 15,
            Piece::Rook => 24,
            Piece::Queen => 32,
            Piece::King => 0,
        };
        let forcing_follow_up = pv
            .get(2)
            .and_then(|uci| ChessMove::from_str(uci).ok())
            .is_some_and(|reply| {
                after_offer.legal(reply) && after_offer.make_move_new(reply).checkers().popcnt() > 0
            });
        let bonus = material_weight + if forcing_follow_up { 16 } else { 8 };
        best_bait_bonus = best_bait_bonus.max(bonus);
    }

    best_bait_bonus.min(56)
}

fn piece_value(piece: Piece) -> i32 {
    match piece {
        Piece::Pawn => 100,
        Piece::Knight => 320,
        Piece::Bishop => 330,
        Piece::Rook => 500,
        Piece::Queen => 900,
        Piece::King => 20_000,
    }
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn internal(message: String) -> Self {
        error!("{message}");
        Self {
            status: StatusCode::BAD_REQUEST,
            message,
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> axum::response::Response {
        (
            self.status,
            Json(serde_json::json!({ "error": self.message })),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::{AnalysisLine, AnalysisResponse, choose_human_move, monster_bonus, parse_info};
    use chess::Board;

    #[test]
    fn parses_multipv_and_centipawn_score() {
        let info = parse_info(
            "info depth 18 seldepth 22 multipv 3 score cp 42 nodes 900 pv e2e4 e7e5 g1f3",
        )
        .expect("valid UCI info line");

        assert_eq!(info.rank, 3);
        assert_eq!(info.score_cp, Some(42));
        assert_eq!(info.mate, None);
        assert_eq!(info.pv, ["e2e4", "e7e5", "g1f3"]);
    }

    #[test]
    fn parses_mate_scores() {
        let info = parse_info("info depth 12 multipv 1 score mate 4 pv f7f8q")
            .expect("valid mate info line");

        assert_eq!(info.mate, Some(4));
        assert_eq!(info.score_cp, None);
    }

    #[test]
    fn monster_does_not_reward_an_unexposed_opening_move() {
        let bonus = monster_bonus(
            &Board::default(),
            &["e2e4".into(), "e7e5".into(), "g1f3".into()],
        );
        assert_eq!(bonus, 0);
    }

    #[test]
    fn humanize_never_selects_a_candidate_outside_the_strength_window() {
        let analysis = AnalysisResponse {
            engine: "Stockfish 19".into(),
            profile: "patricia".into(),
            depth: 16,
            elo: 3190,
            strength_limited: false,
            best_move: "e2e4".into(),
            lines: vec![
                AnalysisLine {
                    rank: 1,
                    score_cp: Some(30),
                    mate: None,
                    personality_bonus: 0,
                    personality_score_cp: Some(30),
                    pv: vec!["e2e4".into()],
                },
                AnalysisLine {
                    rank: 2,
                    score_cp: Some(18),
                    mate: None,
                    personality_bonus: 0,
                    personality_score_cp: Some(18),
                    pv: vec!["d2d4".into()],
                },
                AnalysisLine {
                    rank: 3,
                    score_cp: Some(-80),
                    mate: None,
                    personality_bonus: 0,
                    personality_score_cp: Some(-80),
                    pv: vec!["g1f3".into()],
                },
            ],
            gpu_engine: None,
            gpu_status: "Lc0 não instalado".into(),
            gpu_lines: Vec::new(),
            gpu_elapsed_ms: None,
            elapsed_ms: 1,
        };
        let (chosen, rank) = choose_human_move(&analysis);
        assert!(chosen == "e2e4" || chosen == "d2d4");
        assert!(rank == 1 || rank == 2);
    }
}

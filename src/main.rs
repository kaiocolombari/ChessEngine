use anyhow::{Context, Result, anyhow};
use axum::{
    Router,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Json},
    routing::{get, post},
};
use chess::{Board, ChessMove, Piece};
use serde::{Deserialize, Serialize};
use std::{
    env,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    str::FromStr,
    sync::Arc,
    time::Instant,
};
use tower_http::{services::ServeDir, trace::TraceLayer};
use tracing::{error, info};

#[derive(Clone)]
struct AppState {
    engine_path: PathBuf,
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
    best_move: String,
    lines: Vec<AnalysisLine>,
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
    4
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(env::var("RUST_LOG").unwrap_or_else(|_| "info,tower_http=info".into()))
        .init();

    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let engine_path = resolve_engine(&root)?;
    info!("Using Stockfish engine at {}", engine_path.display());

    let state = Arc::new(AppState {
        engine_path,
        analysis_lock: Arc::new(tokio::sync::Semaphore::new(1)),
    });
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/analyze", post(analyze))
        .route("/api/play", post(play))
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

async fn health(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        engine: "Stockfish 19",
        engine_available: state.engine_path.is_file(),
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
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        analyze_position(&path, request)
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
    analyze(State(state), Json(request)).await
}

fn analyze_position(engine_path: &Path, request: AnalyzeRequest) -> Result<AnalysisResponse> {
    let started = Instant::now();
    let board = Board::from_str(&request.fen)
        .map_err(|error| anyhow!("Invalid FEN position: {error:?}"))?;
    let profile = if request.profile.eq_ignore_ascii_case("patricia") {
        "patricia"
    } else {
        "brilliant"
    };
    let depth = request.depth.clamp(1, 30);
    let elo = request.elo.clamp(1500, 3190);
    let multipv = request.multipv.clamp(1, 8);

    let search_depth = if profile == "brilliant" {
        depth.saturating_add(1).min(30)
    } else {
        depth
    };
    let search_multipv = if profile == "brilliant" {
        multipv.max(8)
    } else {
        multipv.max(4)
    };
    let output = run_uci(engine_path, &request.fen, search_depth, elo, search_multipv)?;
    let mut lines = output.lines;
    for line in &mut lines {
        line.personality_bonus = personality_bonus(&board, &line.pv, profile);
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

    Ok(AnalysisResponse {
        engine: "Stockfish 19".into(),
        profile: profile.into(),
        depth: search_depth,
        elo,
        best_move,
        lines,
        elapsed_ms: started.elapsed().as_millis(),
    })
}

struct UciOutput {
    best_move: String,
    lines: Vec<AnalysisLine>,
}

fn run_uci(engine_path: &Path, fen: &str, depth: u8, elo: u16, multipv: u8) -> Result<UciOutput> {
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
    writeln!(input, "setoption name Threads value 2")?;
    writeln!(input, "setoption name Hash value 128")?;
    writeln!(input, "setoption name UCI_LimitStrength value true")?;
    writeln!(input, "setoption name UCI_Elo value {elo}")?;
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
    })
}

fn wait_for(reader: &mut BufReader<impl std::io::Read>, expected: &str) -> Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err(anyhow!("Stockfish ended before {expected}"));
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
    use super::parse_info;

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
}

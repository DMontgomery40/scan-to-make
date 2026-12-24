mod diagnostics;
mod protocol;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Instant,
};
use tauri::{Manager, State};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{RwLock, Semaphore},
    time::{timeout, Duration},
};
const OBJECT_CACHE_TTL: Duration = Duration::from_secs(2);
struct Bridge {
    regular: Arc<Semaphore>,
    answers: Arc<Semaphore>,
    artifacts: Arc<Semaphore>,
    inputs: Mutex<HashMap<String, (PathBuf, String, Instant)>>,
    socket_path: RwLock<Option<PathBuf>>,
    object_cache: RwLock<HashMap<String, (Value, Instant)>>,
}
type Result<T> = std::result::Result<T, String>;
async fn helper(app: &tauri::AppHandle, args: &[&str], input: Option<Value>) -> Result<Value> {
    let executable = app
        .path()
        .resource_dir()
        .map_err(|_| "Cannot locate app resources.")?
        .join("host/counterpart-host");
    if !executable.is_file() {
        return Err("The Linux host is missing from this installation. Install a Counterpart package with host/counterpart-host and Payload, then try again.".into());
    }
    let mut child = tokio::process::Command::new(executable)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Could not start the bundled Linux host.")?;
    let mut stdin = child.stdin.take().ok_or("Cannot open helper input.")?;
    let stdout = child.stdout.take().ok_or("Cannot read helper output.")?;
    let stderr = child.stderr.take().ok_or("Cannot read helper error.")?;
    let work = async {
        if let Some(value) = input {
            let mut bytes = serde_json::to_vec(&value).map_err(|_| "Invalid helper input.")?;
            if bytes.len() > 65536 {
                return Err("Helper input is too large.".into());
            }
            bytes.push(b'\n');
            stdin
                .write_all(&bytes)
                .await
                .map_err(|_| "Could not send to the host.")?;
            bytes.fill(0);
        }
        drop(stdin);
        let output = async {
            let mut data = Vec::new();
            stdout
                .take(65537)
                .read_to_end(&mut data)
                .await
                .map_err(|_| "Cannot read host reply.")?;
            Ok::<_, String>(data)
        };
        let errors = async {
            let mut data = Vec::new();
            stderr
                .take(8193)
                .read_to_end(&mut data)
                .await
                .map_err(|_| "Cannot read host status.")?;
            Ok::<_, String>(data)
        };
        let (out, err) = tokio::try_join!(output, errors)?;
        if out.len() > 65536 || err.len() > 8192 {
            return Err("The host reply exceeded the size limit.".into());
        }
        let status = child.wait().await.map_err(|_| "Cannot read host status.")?;
        if !status.success() {
            // Contract promises non-secret, actionable errors. Never display credential payloads.
            let message = String::from_utf8_lossy(&err)
                .trim()
                .chars()
                .take(1500)
                .collect::<String>();
            return Err(if message.is_empty() {
                "The Linux host could not complete this action. Check your desktop session and Secret Service.".into()
            } else {
                message
            });
        }
        serde_json::from_slice(&out).map_err(|_| "The host returned an invalid reply.".into())
    };
    timeout(
        Duration::from_secs(if args == ["setup"] { 120 } else { 30 }),
        work,
    )
    .await
    .map_err(|_| {
        "The host did not reply in time. Refresh status before trying again.".to_string()
    })?
}
async fn socket(app: &tauri::AppHandle) -> Result<PathBuf> {
    let status = helper(app, &["status"], None).await?;
    let path = PathBuf::from(
        status["controlSocket"]
            .as_str()
            .ok_or("The host did not provide its control socket.")?,
    );
    if !path.is_absolute() {
        return Err("Invalid host socket path.".into());
    }
    Ok(path)
}
fn is_read_only_control(method: &str) -> bool {
    matches!(
        method,
        "status.get"
            | "jobs.list"
            | "jobs.active"
            | "objects.list"
            | "objects.get"
            | "objects.settings.get"
            | "objects.passActivity"
            | "objects.printers"
            | "objects.filaments"
            | "filaments.list"
            | "filaments.presets"
            | "printers.filaments"
            | "objects.colourMapping"
            | "objects.camera"
            | "confirmations.list"
            | "events.wait"
            | "printers.mcps"
            | "printers.discover"
            | "printers.check"
            | "printers.route"
            | "printers.camera"
            | "devices.list"
            | "pairing.isActive"
            | "nearby.list"
            | "modelAccess.get"
            | "modelAccess.check"
            | "settings.get"
            | "blender.status"
            | "blender.check"
            | "cad.status"
    )
}
async fn request(app: &tauri::AppHandle, method: &str, params: Value) -> Result<Value> {
    control_request(app, method, params)
        .await
        .map_err(protocol::Failure::message)
}
async fn control_request(
    app: &tauri::AppHandle,
    method: &str,
    params: Value,
) -> std::result::Result<Value, protocol::Failure> {
    let state = app.state::<Bridge>();
    let cached = state.socket_path.read().await.clone();
    if let Some(path) = cached {
        match protocol::request(&path, method, params.clone()).await {
            Ok(value) => return Ok(value),
            Err(protocol::Failure::Connect(_)) => {
                // Only retry on pre-connect failure (zero bytes written) in case the companion
                // restarted or its socket path changed.
                *state.socket_path.write().await = None;
            }
            Err(err) => return Err(err),
        }
    }
    let path = socket(app).await.map_err(protocol::Failure::Connect)?;
    *state.socket_path.write().await = Some(path.clone());
    protocol::request(&path, method, params).await
}
#[tauri::command]
async fn host_action(
    app: tauri::AppHandle,
    state: State<'_, Bridge>,
    action: String,
) -> Result<Value> {
    if matches!(action.as_str(), "setup" | "start" | "stop") {
        *state.socket_path.write().await = None;
    }
    let result = match action.as_str() {
        "status" => helper(&app, &["status"], None).await,
        "setup" => helper(&app, &["setup"], None).await,
        "start" => helper(&app, &["service", "start"], None).await,
        "stop" => helper(&app, &["service", "stop"], None).await,
        _ => Err("Unknown host action.".into()),
    };
    if matches!(action.as_str(), "setup" | "start" | "stop") {
        *state.socket_path.write().await = None;
    } else if action == "status" {
        if let Ok(ref status) = result {
            if let Some(p) = status["controlSocket"].as_str() {
                let path = PathBuf::from(p);
                if path.is_absolute() {
                    *state.socket_path.write().await = Some(path);
                }
            }
        }
    }
    result
}
#[tauri::command]
async fn control(
    app: tauri::AppHandle,
    state: State<'_, Bridge>,
    method: String,
    params: Value,
) -> std::result::Result<Value, Value> {
    let report = |error: protocol::Failure| {
        if matches!(
            method.as_str(),
            "objects.makePlate" | "filaments.save" | "filaments.remove" | "printers.setDefault"
                | "filaments.import" | "printers.setSlot"
        ) {
            let refused = !matches!(error, protocol::Failure::Uncertain(_));
            json!({"refused": refused, "message": error.message()})
        } else {
            Value::String(error.message())
        }
    };
    protocol::validate(&method, &params).map_err(|message| report(protocol::Failure::Refused(message)))?;
    // Reserve capacity for answers. No mutex is held while waiting for an MCP's question.
    let pool = if matches!(
        method.as_str(),
        "confirmations.answer"
            | "objects.answerPrintConfirmation"
            | "objects.answerReconstruction"
            | "confirmations.list"
    ) {
        &state.answers
    } else {
        &state.regular
    };
    let _permit = pool.try_acquire().map_err(|_| {
        report(protocol::Failure::Refused("Several requests are already in progress. Wait a moment.".into()))
    })?;
    let reply = control_request(&app, &method, params).await.map_err(report);
    if !is_read_only_control(&method) {
        state.object_cache.write().await.clear();
    }
    reply
}
/// Settings → About → Export Diagnostics… (#799): the companion's `diagnostics.bundle`, saved as a ZIP where the
/// person chooses. The export still saves, with a note, when the companion doesn't answer.
#[tauri::command]
async fn export_diagnostics(app: tauri::AppHandle, state: State<'_, Bridge>) -> Result<Value> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Export Diagnostics")
        .set_file_name("Counterpart Diagnostics.zip")
        .add_filter("ZIP archive", &["zip"])
        .save_file()
        .await
    else {
        return Ok(json!({"saved": false}));
    };
    let _permit = state
        .regular
        .try_acquire()
        .map_err(|_| "Several requests are already in progress. Wait a moment.")?;
    let answer = request(&app, "diagnostics.bundle", json!({})).await;
    let os = std::fs::read_to_string("/etc/os-release")
        .ok()
        .and_then(|text| {
            text.lines()
                .find_map(|line| line.strip_prefix("PRETTY_NAME=").map(|v| v.trim_matches('"').to_string()))
        })
        .unwrap_or_else(|| "Linux".into());
    let about = format!("Counterpart for Linux {}\n{os}\n", app.package_info().version);
    let home = std::env::var("HOME").ok();
    let bytes = diagnostics::zip(&diagnostics::entries(answer.as_ref().map_err(String::as_str), &about, home.as_deref()))?;
    let path = file.path().to_owned();
    tauri::async_runtime::spawn_blocking(move || std::fs::write(&path, bytes))
        .await
        .map_err(|_| "Export stopped.")?
        .map_err(|_| "The diagnostics couldn’t be saved there.")?;
    Ok(json!({"saved": true, "name": file.file_name(), "companion": answer.is_ok()}))
}
#[tauri::command]
async fn store_credential(
    app: tauri::AppHandle,
    choice: Value,
    mut secret: String,
) -> Result<Value> {
    if !matches!(choice["kind"].as_str(), Some("api" | "endpoint"))
        || secret.is_empty()
        || secret.len() > 16384
    {
        return Err("Enter a key for an API provider or endpoint.".into());
    }
    let input = json!({"choice":choice,"secret":secret});
    secret.clear();
    helper(&app, &["credentials", "store"], Some(input)).await
}
fn relative(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 4096
        && !path.contains('\\')
        && !path.contains('\0')
        && Path::new(path)
            .components()
            .all(|p| matches!(p, Component::Normal(_)))
}
fn referenced(o: &Value, path: &str) -> bool {
    if !relative(path) {
        return false;
    }
    let pointers = ["/current/model", "/credit/thumbnail", "/ask/photo"];
    if pointers
        .iter()
        .any(|p| o.pointer(p).and_then(Value::as_str) == Some(path))
    {
        return true;
    }
    // A multi-part design's merged mesh beside its 3MF (#769): what Explore in 3D turns. A designer's published 3MF has none.
    if o["kind"].as_str() != Some("published") {
        if let Some(model) = o.pointer("/current/model").and_then(Value::as_str) {
            if model.to_lowercase().ends_with(".3mf") && model.starts_with("current/") && path == "current/model.stl" {
                return true;
            }
        }
    }
    // #691: each part's own mesh, as the project lists it (the companion's file route serves the same ones).
    let part_mesh = |parts: &Value| parts.as_array().into_iter().flatten().any(|part| part["mesh"].as_str() == Some(path));
    if part_mesh(&o["current"]["parts"]) || o["versions"].as_array().into_iter().flatten().any(|v| part_mesh(&v["result"]["parts"])) {
        return true;
    }
    for pointer in ["/current/renders", "/photos", "/requestPhotos"] {
        if let Some(list) = o.pointer(pointer).and_then(Value::as_array) {
            if list.iter().any(|v| {
                v.as_str()
                    .is_some_and(|s| s == path || format!("photos/{s}") == path)
            }) {
                return true;
            }
        }
    }
    if o.pointer("/ask/options")
        .and_then(Value::as_array)
        .is_some_and(|options| {
            options
                .iter()
                .any(|option| option["thumbnail"].as_str() == Some(path))
        })
    {
        return true;
    }
    // A sealed design's own files (#616): its model, renders and pictures, exactly as its `versions[]` entry lists them.
    if let Some(versions) = o["versions"].as_array() {
        for version in versions {
            let listed = [&version["result"]["model"], &version["picture"]]
                .into_iter()
                .chain(version["result"]["renders"].as_array().into_iter().flatten())
                .chain(version["pictures"].as_object().into_iter().flat_map(|m| m.values()));
            if listed.into_iter().any(|v| v.as_str() == Some(path)) {
                return true;
            }
            // The merged mesh sealed beside a multi-part design's 3MF (#769).
            if let Some(model) = version["result"]["model"].as_str() {
                if model.to_lowercase().ends_with(".3mf") {
                    if let Some((folder, _)) = model.rsplit_once('/') {
                        if path == format!("{folder}/model.stl") {
                            return true;
                        }
                    }
                }
            }
        }
    }
    for list in ["plates", "passes", "messages"] {
        if let Some(items) = o[list].as_array() {
            for item in items {
                if item["thumbnail"].as_str() == Some(path) {
                    return true;
                }
                if let Some(photos) = item["photos"].as_array() {
                    if photos
                        .iter()
                        .any(|v| v.as_str().is_some_and(|s| format!("photos/{s}") == path))
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}
fn read_scoped(root: &Path, path: &str) -> Result<Vec<u8>> {
    use std::os::unix::fs::OpenOptionsExt;
    if !relative(path) {
        return Err("Invalid artifact path.".into());
    }
    let root = root
        .canonicalize()
        .map_err(|_| "Project files are unavailable.")?;
    let target = root
        .join(path)
        .canonicalize()
        .map_err(|_| "This artifact is not available yet.")?;
    if !target.starts_with(&root) {
        return Err("This artifact is outside the project.".into());
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&target)
        .map_err(|_| "Cannot open this artifact.")?;
    // Check the opened descriptor, too: reject symlink/ancestor swaps between canonicalize and open.
    let opened = std::fs::read_link(format!(
        "/proc/self/fd/{}",
        std::os::fd::AsRawFd::as_raw_fd(&file)
    ))
    .map_err(|_| "Cannot verify artifact location.")?;
    if !opened.starts_with(&root) {
        return Err("Artifact location changed. Refresh the project.".into());
    }
    let metadata = file
        .metadata()
        .map_err(|_| "Cannot inspect this artifact.")?;
    if !metadata.is_file() || metadata.len() > 64 * 1024 * 1024 {
        return Err(
            "This preview is not a regular file under 64 MB. Open it in your modeling app.".into(),
        );
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    std::io::Read::read_to_end(
        &mut std::io::Read::take(file, 64 * 1024 * 1024 + 1),
        &mut bytes,
    )
    .map_err(|_| "Cannot read this artifact.")?;
    if bytes.len() > 64 * 1024 * 1024 {
        return Err("This artifact grew beyond the preview limit.".into());
    }
    Ok(bytes)
}
async fn fetch_and_cache_object(app: &tauri::AppHandle, id: &str) -> Result<Value> {
    let value = request(app, "objects.get", json!({"id": id})).await?;
    let state = app.state::<Bridge>();
    let mut cache = state.object_cache.write().await;
    if cache.len() >= 64 {
        cache.retain(|_, (_, at)| at.elapsed() < OBJECT_CACHE_TTL);
        if cache.len() >= 64 {
            cache.clear();
        }
    }
    cache.insert(id.to_owned(), (value.clone(), Instant::now()));
    Ok(value)
}
async fn project_file(app: &tauri::AppHandle, id: &str, path: &str) -> Result<(PathBuf, Vec<u8>)> {
    let state = app.state::<Bridge>();
    let cached = {
        let cache = state.object_cache.read().await;
        cache
            .get(id)
            .filter(|(_, at)| at.elapsed() < OBJECT_CACHE_TTL)
            .map(|(v, _)| v.clone())
    };
    let (value, from_cache) = match cached {
        Some(v) => (v, true),
        None => (fetch_and_cache_object(app, id).await?, false),
    };
    let value = if referenced(&value["object"], path) {
        value
    } else if from_cache {
        // Re-check fresh companion state in case a newly created artifact appeared within the TTL.
        let fresh = fetch_and_cache_object(app, id).await?;
        if !referenced(&fresh["object"], path) {
            return Err("This file is not a preview belonging to this project.".into());
        }
        fresh
    } else {
        return Err("This file is not a preview belonging to this project.".into());
    };
    let o = &value["object"];
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();
    if !["stl", "png", "jpg", "jpeg", "webp"].contains(&ext.as_str()) {
        return Err("Use a still preview or open this model in a modeling app. Interactive preview supports STL.".into());
    }
    let root = PathBuf::from(
        o["directory"]
            .as_str()
            .ok_or("Missing project directory.")?,
    );
    let p = root.clone();
    let s = path.to_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || read_scoped(&p, &s))
        .await
        .map_err(|_| "Preview reader stopped.")??;
    Ok((root, bytes))
}
#[tauri::command]
async fn read_artifact(
    app: tauri::AppHandle,
    state: State<'_, Bridge>,
    id: String,
    path: String,
) -> Result<tauri::ipc::Response> {
    let _permit = state
        .artifacts
        .acquire()
        .await
        .map_err(|_| "Preview reader stopped.")?;
    Ok(tauri::ipc::Response::new(
        project_file(&app, &id, &path).await?.1,
    ))
}
/// The only reconstruction preview path this window can read: derived here from
/// the review id the companion currently publishes for this object. The caller
/// supplies ids only, never a path.
fn reconstruction_preview_path(object: &Value, review_id: &str) -> Result<String> {
    let parsed = uuid::Uuid::parse_str(review_id)
        .map_err(|_| "That review is no longer current. Refresh the project.")?;
    let canonical = parsed.to_string();
    let review = object.get("reconstructionReview");
    let current = review.and_then(|r| r.get("id")).and_then(Value::as_str);
    if current != Some(canonical.as_str()) {
        return Err("That review has been answered or replaced. Refresh the project.".into());
    }
    let expected = format!("reconstruction-preview.stl?reviewId={canonical}");
    if review.and_then(|r| r.get("preview")).and_then(Value::as_str) != Some(expected.as_str()) {
        return Err("This review preview does not match the current review. Refresh the project.".into());
    }
    Ok(format!("reconstruction/preview-{canonical}.stl"))
}
#[tauri::command]
async fn read_reconstruction_preview(
    app: tauri::AppHandle,
    state: State<'_, Bridge>,
    id: String,
    review_id: String,
) -> Result<tauri::ipc::Response> {
    if uuid::Uuid::parse_str(&id).is_err() {
        return Err("Invalid project.".into());
    }
    let _permit = state
        .artifacts
        .acquire()
        .await
        .map_err(|_| "Preview reader stopped.")?;
    // Fresh companion state decides what may be read; a stale review id serves nothing.
    let value = request(&app, "objects.get", json!({"id":id})).await?;
    let object = &value["object"];
    let path = reconstruction_preview_path(object, &review_id)?;
    let root = PathBuf::from(
        object["directory"]
            .as_str()
            .ok_or("Missing project directory.")?,
    );
    let bytes = tauri::async_runtime::spawn_blocking(move || read_scoped(&root, &path))
        .await
        .map_err(|_| "Preview reader stopped.")??;
    Ok(tauri::ipc::Response::new(bytes))
}
// Intentionally outside the renderer's control allowlist. Only the native picker supplies a path.
#[tauri::command]
async fn identify_filament_photo(app: tauri::AppHandle, destination_id: Option<String>) -> Result<Value> {
    let mut params = json!({});
    if let Some(id) = destination_id {
        params["destinationId"] = json!(id);
        protocol::validate("filaments.presets", &params)?;
    }
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Choose Spool Photo")
        .add_filter("Spool photo", &["jpeg", "jpg", "png", "webp", "heic"])
        .pick_file().await else { return Ok(Value::Null) };
    let state = app.state::<Bridge>();
    let _permit = state.regular.try_acquire().map_err(|_| "Try again in a moment.")?;
    let path = file.path();
    let meta = tokio::fs::symlink_metadata(path).await.map_err(|_| "Couldn’t read the photo.")?;
    if !meta.is_file() || !path.is_absolute() || !(1..=15 * 1024 * 1024).contains(&meta.len()) {
        return Err("Choose a photo up to 15 MB.".into());
    }
    params["path"] = json!(path.to_str().ok_or("Choose a photo with a UTF-8 filename.")?);
    request(&app, "filaments.identify", params).await
}

#[tauri::command]
async fn preview_file() -> Result<tauri::ipc::Response> {
    let file = rfd::AsyncFileDialog::new()
        .set_title("Preview an STL model")
        .add_filter("STL model", &["stl"])
        .pick_file()
        .await;
    let Some(file) = file else {
        return Ok(tauri::ipc::Response::new(Vec::new()));
    };
    let path = file.path().to_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_scoped(
            path.parent().ok_or("Invalid file.")?,
            path.file_name()
                .and_then(|n| n.to_str())
                .ok_or("Invalid filename.")?,
        )
    })
    .await
    .map_err(|_| "Preview reader stopped.")??;
    Ok(tauri::ipc::Response::new(bytes))
}
#[tauri::command]
async fn pick_inputs(state: State<'_, Bridge>, kind: String) -> Result<Value> {
    let extensions = match kind.as_str() {
        "model" => vec!["3mf", "stl"],
        "photos" => vec!["jpg", "jpeg", "png", "heic", "webp"],
        "scan" => vec!["stl", "obj", "usdz"],
        _ => return Err("Unsupported input kind.".into()),
    };
    let files = rfd::AsyncFileDialog::new()
        .set_title("Add files to your new project")
        .add_filter("Project files", &extensions)
        .pick_files()
        .await
        .unwrap_or_default();
    if files.len() > 24 {
        return Err("Choose at most 24 files at a time.".into());
    }
    let mut grants = state.inputs.lock().map_err(|_| "File picker stopped.")?;
    grants.retain(|_, (_, _, at)| at.elapsed().as_secs() < 3600);
    if grants.len() + files.len() > 100 {
        return Err("Too many pending files. Finish or close this project first.".into());
    }
    let mut result = Vec::new();
    for file in files {
        let token = uuid::Uuid::new_v4().to_string();
        result.push(json!({"token":token,"name":file.file_name(),"kind":kind}));
        grants.insert(
            token,
            (file.path().to_owned(), kind.clone(), Instant::now()),
        );
    }
    Ok(json!(result))
}
#[tauri::command]
async fn release_inputs(state: State<'_, Bridge>, tokens: Vec<String>) -> Result<()> {
    let mut grants = state.inputs.lock().map_err(|_| "File picker stopped.")?;
    for token in tokens.into_iter().take(100) {
        grants.remove(&token);
    }
    Ok(())
}
#[tauri::command]
async fn import_selected(
    app: tauri::AppHandle,
    state: State<'_, Bridge>,
    id: String,
    tokens: Vec<String>,
) -> Result<Value> {
    if uuid::Uuid::parse_str(&id).is_err() || tokens.len() > 100 {
        return Err("Invalid project import.".into());
    }
    let selected = {
        let mut grants = state.inputs.lock().map_err(|_| "File picker stopped.")?;
        if tokens.iter().any(|t| {
            !grants
                .get(t)
                .is_some_and(|(_, _, at)| at.elapsed().as_secs() < 3600)
        }) {
            return Err("The selected files expired. Choose them again.".into());
        }
        tokens
            .into_iter()
            .filter_map(|t| grants.remove(&t))
            .collect::<Vec<_>>()
    };
    let mut imported = 0;
    let mut object = Value::Null;
    let mut errors = Vec::new();
    for (path, kind, _) in selected {
        match request(
            &app,
            "objects.addFile",
            json!({"id":id,"kind":kind,"path":path.to_string_lossy()}),
        )
        .await
        {
            Ok(r) => {
                imported += 1;
                object = r["object"].clone()
            }
            Err(e) => {
                errors.push(format!("Import stopped after {imported} files. {e} Check the project before selecting the remaining files again."));
                break;
            }
        }
    }
    if imported > 0 {
        state.object_cache.write().await.clear();
    }
    Ok(json!({"object":object,"imported":imported,"errors":errors}))
}
#[tauri::command]
async fn import_files(
    app: tauri::AppHandle,
    state: State<'_, Bridge>,
    id: String,
    kind: String,
    for_message: bool,
) -> Result<Value> {
    let extensions = match kind.as_str() {
        "model" => vec!["3mf", "stl"],
        "photos" => vec!["jpg", "jpeg", "png", "heic", "webp"],
        "scan" => vec!["stl", "obj", "usdz"],
        _ => return Err("Unsupported input kind.".into()),
    };
    let files = rfd::AsyncFileDialog::new()
        .set_title("Add files to this project")
        .add_filter("Project files", &extensions)
        .pick_files()
        .await;
    let mut names = Vec::<Value>::new();
    let mut imported = 0;
    let mut errors = Vec::new();
    let mut object = Value::Null;
    let files = files.unwrap_or_default();
    if files.len() > 24 {
        return Err("Choose at most 24 files at a time. No files were imported.".into());
    }
    for file in files {
        let path = file.path().to_string_lossy().to_string();
        let result = request(
            &app,
            "objects.addFile",
            json!({"id":id,"kind":kind,"path":path,"forMessage":for_message}),
        )
        .await;
        match result {
            Ok(reply) => {
                imported += 1;
                object = reply["object"].clone();
                if let Some(name) = reply.get("photoName").or_else(|| reply.get("name")) {
                    names.push(name.clone())
                }
            }
            Err(e) => {
                errors.push(format!("{}: {e}", file.file_name()));
                break;
            }
        }
    }
    if imported > 0 {
        state.object_cache.write().await.clear();
    }
    Ok(json!({"object":object,"photoNames":names,"imported":imported,"errors":errors}))
}
fn valid_queue(queue: &Value) -> bool {
    let Some(items) = queue.as_array() else {
        return false;
    };
    items.len() <= 100
        && items.iter().all(|q| {
            q["id"]
                .as_str()
                .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
                && q["projectId"]
                    .as_str()
                    .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
                && q["note"]
                    .as_str()
                    .is_some_and(|n| !n.trim().is_empty() && n.len() <= 16000)
                && matches!(
                    q["state"].as_str(),
                    Some("queued" | "sending" | "uncertain")
                )
                && q["photos"].as_array().is_some_and(|p| {
                    p.len() <= 100
                        && p.iter().all(|n| {
                            n.as_str().is_some_and(|n| {
                                n.len() <= 128 && !n.contains('/') && !n.contains('\\')
                            })
                        })
                })
        })
}
#[tauri::command]
async fn load_change_queue(app: tauri::AppHandle) -> Result<Value> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|_| "Cannot locate saved changes.")?
        .join("changes.json");
    match tokio::fs::read(path).await {
        Ok(bytes) => {
            if bytes.len() > 2 * 1024 * 1024 {
                return Err("Saved changes exceed the limit.".into());
            }
            let queue: Value = serde_json::from_slice(&bytes)
                .map_err(|_| "Saved changes could not be read. They have not been removed.")?;
            if !valid_queue(&queue) {
                return Err("Saved changes are invalid. They have not been removed.".into());
            }
            Ok(queue)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!([])),
        Err(_) => Err("Could not read saved changes.".into()),
    }
}
#[tauri::command]
async fn save_change_queue(app: tauri::AppHandle, queue: Value) -> Result<()> {
    if !valid_queue(&queue) {
        return Err("The saved change queue is invalid or full (100 requests).".into());
    }
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|_| "Cannot locate saved changes.")?;
    tokio::fs::create_dir_all(&directory)
        .await
        .map_err(|_| "Cannot save changes.")?;
    let bytes = serde_json::to_vec(&queue).map_err(|_| "Invalid saved changes.")?;
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("Saved changes exceed the size limit.".into());
    }
    let temporary = directory.join(format!("changes-{}.tmp", uuid::Uuid::new_v4()));
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temporary)
        .map_err(|_| "Cannot save changes.")?;
    std::io::Write::write_all(&mut file, &bytes).map_err(|_| "Cannot save changes.")?;
    file.sync_all().map_err(|_| "Cannot save changes.")?;
    tokio::fs::rename(&temporary, directory.join("changes.json"))
        .await
        .map_err(|_| "Cannot save changes.")?;
    Ok(())
}
/// Adds a found MCP folder as it is. `model` is the person's choice when its MCP needs one Counterpart couldn't tell
/// (the companion checks it against that MCP's own list); otherwise the model discovery found.
#[tauri::command]
async fn add_discovered_printer(app: tauri::AppHandle, id: String, model: Option<String>) -> Result<Value> {
    let discovery = request(&app, "printers.discover", json!({})).await?;
    let candidate = discovery["found"]
        .as_array()
        .and_then(|list| list.iter().find(|p| p["id"].as_str() == Some(&id)))
        .ok_or("That printer is no longer discoverable. Find printers again.")?;
    let folder = candidate["folder"]
        .as_str()
        .ok_or("Enter this printer’s connection settings.")?;
    let mut printer = json!({"folder":folder});
    if let Some(model) = model.as_deref().or(candidate["model"].as_str()) {
        printer["model"] = json!(model)
    }
    request(&app, "printers.add", json!({"printer":printer})).await
}
#[tauri::command]
async fn open_link(url: String) -> Result<()> {
    let parsed = url::Url::parse(&url).map_err(|_| "Invalid link.")?;
    if !["https", "http"].contains(&parsed.scheme())
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || url.len() > 4096
    {
        return Err("Only web links can be opened.".into());
    }
    launch("xdg-open", &[parsed.as_str()]).await
}
async fn launch(command: &str, args: &[&str]) -> Result<()> {
    let mut child = tokio::process::Command::new(command)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| format!("Install {command} to open this file."))?;
    tauri::async_runtime::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(())
}
#[tauri::command]
async fn open_project(app: tauri::AppHandle, id: String, application: String) -> Result<()> {
    let value = request(&app, "objects.get", json!({"id":id})).await?;
    let o = &value["object"];
    let root = PathBuf::from(
        o["directory"]
            .as_str()
            .ok_or("Missing project directory.")?,
    )
    .canonicalize()
    .map_err(|_| "Project files unavailable.")?;
    if application == "folder" {
        return launch("xdg-open", &[root.to_str().ok_or("Invalid project path.")?]).await;
    }
    let command = match application.as_str() {
        "blender" => "blender",
        "bambu-studio" => "bambu-studio",
        "orca" => "orca-slicer",
        _ => return Err("Unsupported editor.".into()),
    };
    let path = o
        .pointer("/current/model")
        .and_then(Value::as_str)
        .ok_or("There is no model yet.")?;
    if !relative(path) {
        return Err("Invalid model path.".into());
    }
    let name = Path::new(path)
        .file_name()
        .ok_or("Invalid model name.")?
        .to_owned();
    let selected = path.to_owned();
    let bytes = tauri::async_runtime::spawn_blocking(move || read_scoped(&root, &selected))
        .await
        .map_err(|_| "Model reader stopped.")??;
    // Editors receive a separate copy, never the retained original.
    let copies = app
        .path()
        .app_cache_dir()
        .map_err(|_| "Cannot create editable copy.")?
        .join("editor-copies")
        .join(uuid::Uuid::new_v4().to_string());
    tokio::fs::create_dir_all(&copies)
        .await
        .map_err(|_| "Cannot create editable copy.")?;
    let destination = copies.join(name);
    tokio::fs::write(&destination, bytes)
        .await
        .map_err(|_| "Cannot copy model for editor.")?;
    launch(
        command,
        &[destination.to_str().ok_or("Invalid model path.")?],
    )
    .await
}
fn main() {
    tauri::Builder::default()
        .manage(Bridge {
            regular: Arc::new(Semaphore::new(8)),
            answers: Arc::new(Semaphore::new(3)),
            artifacts: Arc::new(Semaphore::new(8)),
            inputs: Mutex::new(HashMap::new()),
            socket_path: RwLock::new(None),
            object_cache: RwLock::new(HashMap::new()),
        })
        .invoke_handler(tauri::generate_handler![
            host_action,
            control,
            export_diagnostics,
            load_change_queue,
            save_change_queue,
            add_discovered_printer,
            store_credential,
            read_artifact,
            read_reconstruction_preview,
            identify_filament_photo,
            preview_file,
            import_files,
            pick_inputs,
            import_selected,
            release_inputs,
            open_link,
            open_project
        ])
        .run(tauri::generate_context!())
        .expect("Counterpart could not start");
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scope_rejects_traversal_and_unreferenced_files() {
        let o = json!({"current":{"model":"current/model.stl","renders":["current/front.png"]},"photos":["one.jpg"]});
        assert!(referenced(&o, "photos/one.jpg"));
        assert!(referenced(&o, "current/model.stl"));
        for p in [
            "../x",
            "/etc/passwd",
            "current/../../secret",
            "object.json",
            "photos/other.jpg",
        ] {
            assert!(!referenced(&o, p));
        }
    }
    #[test]
    fn a_multi_part_designs_merged_mesh_is_readable_and_a_published_3mf_has_none() {
        // #769: David's Pink snap-lid box: current/model.3mf, its merged current/model.stl, a sealed touched.3mf beside its model.stl.
        let id = "64cb716c-5fea-89b0-a10b-d163ebfca3bc";
        let o = json!({"kind":"fit","current":{"model":"current/model.3mf","renders":[]},
            "versions":[{"id":id,"result":{"model":format!("versions/{id}/touched.3mf"),"renders":[]}}]});
        assert!(referenced(&o, "current/model.stl"));
        assert!(referenced(&o, &format!("versions/{id}/model.stl")));
        assert!(!referenced(&o, "current/secret.stl"));
        assert!(!referenced(&o, &format!("versions/{id}/other.stl")));
        let published = json!({"kind":"published","current":{"model":"original/x.3mf","renders":[]}});
        assert!(!referenced(&published, "current/model.stl"));
        let stl = json!({"kind":"fit","current":{"model":"current/model.stl","renders":[]},
            "versions":[{"id":id,"result":{"model":format!("versions/{id}/touched.stl"),"renders":[]}}]});
        assert!(referenced(&stl, &format!("versions/{id}/touched.stl")));
        assert!(!referenced(&stl, &format!("versions/{id}/model.stl")), "no merged mesh beside an STL design");
    }

    #[test]
    fn a_sealed_designs_listed_files_are_readable_and_nothing_else_under_versions() {
        let id = "10000000-0000-4000-8000-000000000001";
        // #691: the part meshes a project lists, current and sealed, and nothing else under parts/.
        let parts = json!({"current":{"model":"current/model.3mf","renders":[],"parts":[{"id":"1/1","mesh":"current/parts/part-1.stl"}]},
            "versions":[{"id":id,"result":{"model":format!("versions/{id}/model.3mf"),"renders":[],"parts":[{"id":"1/1","mesh":format!("versions/{id}/parts/part-1.stl")}]}}]});
        assert!(referenced(&parts, "current/parts/part-1.stl"));
        assert!(referenced(&parts, &format!("versions/{id}/parts/part-1.stl")));
        assert!(!referenced(&parts, "current/parts/part-2.stl"));
        assert!(!referenced(&parts, "current/parts/../../object.json"));
        let o = json!({"versions":[{"id":id,"result":{"model":format!("versions/{id}/model.stl"),"renders":[format!("versions/{id}/renders/front.png")]},
            "picture":format!("versions/{id}/pictures/part.png"),"pictures":{"part":format!("versions/{id}/pictures/part.png"),"scan":format!("versions/{id}/pictures/scan.png")}}]});
        for p in ["model.stl", "renders/front.png", "pictures/part.png", "pictures/scan.png"] {
            assert!(referenced(&o, &format!("versions/{id}/{p}")), "{p}");
        }
        for p in [format!("versions/{id}/design.json"), format!("versions/{id}/../../object.json"), "versions/other/model.stl".to_string()] {
            assert!(!referenced(&o, &p), "{p}");
        }
    }
    #[test]
    fn reconstruction_preview_is_derived_from_current_review_only() {
        let id = "123e4567-e89b-42d3-a456-426614174000";
        let o = json!({"reconstructionReview":{"id":id,"preview":format!("reconstruction-preview.stl?reviewId={id}")}});
        assert_eq!(
            reconstruction_preview_path(&o, id).unwrap(),
            format!("reconstruction/preview-{id}.stl")
        );
        // Stale, missing, malformed, or mismatched reviews serve nothing.
        assert!(reconstruction_preview_path(&o, "123e4567-e89b-42d3-a456-426614174999").is_err());
        assert!(reconstruction_preview_path(&o, "../secret").is_err());
        assert!(reconstruction_preview_path(&json!({}), id).is_err());
        let wrong_preview = json!({"reconstructionReview":{"id":id,"preview":"reconstruction-preview.stl?reviewId=123e4567-e89b-42d3-a456-426614174999"}});
        assert!(reconstruction_preview_path(&wrong_preview, id).is_err());
        // The private preview is not a generally referenced artifact either.
        assert!(!referenced(&o, &format!("reconstruction/preview-{id}.stl")));
    }
    #[test]
    fn read_only_control_classification_separates_mutations() {
        for ro in ["filaments.presets", "printers.filaments", "filaments.list", "status.get", "objects.get", "objects.list", "events.wait", "confirmations.list"] {
            assert!(is_read_only_control(ro), "{ro} should be read-only");
        }
        for rw in [
            "objects.makePlate",
            "filaments.save",
            "filaments.import",
            "printers.setSlot",
            "filaments.remove",
            "objects.create",
            "objects.correct",
            "objects.delete",
            "objects.print",
            "objects.selectPlate",
            "objects.answerAsk",
            "confirmations.answer",
            "settings.set",
            "printers.setDefault",
        ] {
            assert!(!is_read_only_control(rw), "{rw} should invalidate object cache");
        }
    }
}
#[cfg(test)]
mod filesystem_tests {
    use super::*;
    #[test]
    // The Linux app's own test; on macOS (a conductor's local run) it fails for a reason the app never meets (#818).
    #[cfg_attr(target_os = "macos", ignore = "Linux-only behaviour (#818)")]
    fn rejects_symlinks_escaping_project() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        std::os::unix::fs::symlink("/etc/passwd", dir.join("render.png")).unwrap();
        assert!(read_scoped(&dir, "render.png").is_err());
        std::fs::write(dir.join("real.stl"), b"solid test").unwrap();
        assert_eq!(read_scoped(&dir, "real.stl").unwrap(), b"solid test");
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn rejects_unsafe_persisted_correction_queue() {
        assert!(!valid_queue(&json!([{"id":"not-a-uuid"}])));
        assert!(valid_queue(&json!([])));
    }
}

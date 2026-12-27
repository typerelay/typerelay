use crate::{database::Database, editor::Paths};
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, BTreeSet}, fs, io::{ErrorKind, Read, Write}, net::{TcpListener, TcpStream}, path::{Path, PathBuf}, sync::atomic::{AtomicBool,Ordering}, time::{Duration, Instant}};
use uuid::Uuid;
#[derive(Clone, Serialize, Deserialize)]
pub struct Credentials { pub server: String, pub access_token: String, pub refresh_token: String, #[serde(default)] pub account: Option<String>, #[serde(default)] pub device: Option<String>, #[serde(default)] pub user: Option<String> }
#[derive(Serialize, Deserialize)]
struct StoredCredentials {
    #[serde(flatten)]
    credentials: Credentials,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh_request_id: Option<String>,
}
#[derive(Debug)]
pub struct ServerError { pub status: u16, message: String }
impl std::fmt::Display for ServerError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(formatter, "Server {}: {}", self.status, self.message) }
}
impl std::error::Error for ServerError {}
impl ServerError {
    fn rejected(error: &anyhow::Error) -> bool {
        matches!(error.downcast_ref::<Self>().map(|error|error.status), Some(400 | 403 | 404 | 409 | 410 | 413 | 415 | 422))
    }
}
#[derive(Debug)]
struct MissingPendingImage;
impl std::fmt::Display for MissingPendingImage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { formatter.write_str("Pending image is missing locally") }
}
impl std::error::Error for MissingPendingImage {}

pub struct Sync { root: PathBuf, directory: PathBuf, client: reqwest::blocking::Client }
impl Sync {
    pub fn new(root: PathBuf, directory: PathBuf) -> Result<Self> {
        fs::create_dir_all(root.join("sync"))?;
        fs::create_dir_all(&directory)?;
		#[cfg_attr(not(target_os="linux"),allow(unused_mut))]
        let mut builder=reqwest::blocking::Client::builder().timeout(Duration::from_secs(15)).redirect(reqwest::redirect::Policy::none());
        #[cfg(target_os="linux")]
        if let Some(home)=std::env::var_os("HOME"){let database=PathBuf::from(home).join(".pki/nssdb");let certutil=Path::new("/usr/bin/certutil");if database.is_dir()&&certutil.is_file(){let database=format!("sql:{}",database.display());if let Ok(output)=std::process::Command::new(certutil).args(["-L","-d",&database]).output(){for nickname in Self::trusted_nss_nicknames(&String::from_utf8_lossy(&output.stdout)).into_iter().take(64){if let Ok(output)=std::process::Command::new(certutil).args(["-L","-d",&database,"-n",&nickname,"-a"]).output()&&output.status.success()&&let Ok(certificate)=reqwest::Certificate::from_pem(&output.stdout){builder=builder.add_root_certificate(certificate);}}}}}
        Ok(Self { root, directory, client: builder.build()? })
    }
    #[cfg(target_os="linux")]
    fn trusted_nss_nicknames(list:&str)->Vec<String>{list.lines().filter_map(|line|{let line=line.trim();let(index,trust)=line.char_indices().rev().find(|(_,character)|character.is_whitespace()).map(|(index,_)|(index,line[index..].trim()))?;if trust.split(',').next().is_some_and(|flags|flags.contains('C')){Some(line[..index].trim().into())}else{None}}).collect()}
    fn path(&self, name: &str) -> PathBuf { self.root.join("sync").join(name) }
    fn lock(&self) -> Result<fs::File> {
        let file = fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).open(self.path("worker.lock"))?;
        file.try_lock_exclusive().context("Sync already running")?;
        Ok(file)
    }
    fn stored_credentials(&self) -> Result<StoredCredentials> { Ok(serde_json::from_slice(&fs::read(self.path("credentials.json")).context("Connect first: typerelay connect --server URL")?)?) }
    fn credentials(&self) -> Result<Credentials> { Ok(self.stored_credentials()?.credentials) }
    fn secret(&self, credentials: &Credentials) -> Result<()> {
        self.save_credentials(&StoredCredentials { credentials: credentials.clone(), refresh_request_id: None })
    }
    fn save_credentials(&self, stored: &StoredCredentials) -> Result<()> {
        let path = self.path("credentials.json");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // The atomic writer copies existing permissions onto the temporary file.
            match fs::set_permissions(&path, fs::Permissions::from_mode(0o600)) {
                Err(error) if error.kind() != ErrorKind::NotFound => return Err(error.into()),
                _ => (),
            }
        }
        Paths::atomic_write(&path, &serde_json::to_vec(stored)?, false)
    }
    fn refresh_credentials(&self, credentials: &Credentials) -> Result<Credentials> {
        let lock = fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).open(self.path("credentials.lock"))?;
        lock.lock_exclusive()?;
        let mut stored = self.stored_credentials()?;
        let latest = &stored.credentials;
        ensure!(latest.server == credentials.server && latest.account == credentials.account && latest.device == credentials.device && credentials.user.as_ref().is_none_or(|user| latest.user.as_ref() == Some(user)), "Connection changed; retry from the current account");
        if latest.access_token != credentials.access_token { return Ok(stored.credentials); }
        ensure!(!latest.refresh_token.is_empty(), "Missing refresh token");
        if stored.refresh_request_id.is_none() {
            stored.refresh_request_id = Some(format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()));
            self.save_credentials(&stored)?;
        }
        let response = self.client.post(format!("{}/oauth/token", latest.server)).json(&json!({"grant_type":"refresh_token","client_id":"typerelay-desktop","refresh_token":latest.refresh_token,"refresh_request_id":stored.refresh_request_id})).send()?;
        let status = response.status();
        // A rejected sign-in says nothing about the queued edit that triggered it.
        ensure!(status.is_success(), "Credential refresh failed (HTTP {})", status.as_u16());
        let tokens: Value = response.json()?;
        let latest = &mut stored.credentials;
        for (name, expected) in [("account", &mut latest.account), ("device", &mut latest.device), ("user", &mut latest.user)] {
            if let Some(identity) = tokens.get(name) {
                let identity = identity.as_str().filter(|value| !value.is_empty()).context("Invalid refresh identity")?;
                ensure!(expected.as_deref().is_none_or(|expected| expected == identity), "Connection changed; reconnect before continuing");
                *expected = Some(identity.into());
            }
        }
        latest.access_token = tokens["access_token"].as_str().filter(|value| !value.is_empty()).context("Missing access token")?.into();
        latest.refresh_token = tokens["refresh_token"].as_str().filter(|value| !value.is_empty()).context("Missing refresh token")?.into();
        stored.refresh_request_id = None;
        self.save_credentials(&stored)?;
        Ok(stored.credentials)
    }
    fn response(response: reqwest::blocking::Response) -> Result<Value> {
        let status = response.status();
        let body = response.text()?;
        // Read text first: an HTML error page (captive portal, proxy) must never mask the HTTP status.
        if !status.is_success() { let value: Value = serde_json::from_str(&body).unwrap_or(Value::Null); return Err(ServerError { status: status.as_u16(), message: if status.as_u16()==426 {"Server and client versions must match: rich text requires sync protocol 6".into()}else{value["error"].as_str().unwrap_or("Request failed").into()} }.into()); }
        Ok(serde_json::from_str(&body)?)
    }
    fn callback(stream: &mut TcpStream, state: &str, timeout: Duration) -> Result<Option<BTreeMap<String, String>>> {
        stream.set_read_timeout(Some(timeout))?;
        let mut buffer = [0u8; 8192];
        let length = match stream.read(&mut buffer) { Ok(0) => return Ok(None), Ok(length) => length, Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => return Ok(None), Err(error) => return Err(error.into()) };
        let Ok(request) = std::str::from_utf8(&buffer[..length]) else { return Ok(None); };
        let target = request.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
        let Ok(callback) = url::Url::parse(&format!("http://127.0.0.1{target}")) else { return Ok(None); };
        let params: BTreeMap<_, _> = callback.query_pairs().into_owned().collect();
        if callback.path() != "/callback" || params.get("state").map(String::as_str) != Some(state) { let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); return Ok(None); }
        Ok(Some(params))
    }
    fn request(&self, credentials: &mut Credentials, method: reqwest::Method, path: &str, body: Option<&Value>) -> Result<Value> {
        let send = |credentials: &Credentials| {
            let request = self.client.request(method.clone(), format!("{}/api/v2/{path}", credentials.server)).bearer_auth(&credentials.access_token).header("X-TypeRelay-Sync-Protocol", "6").header("X-TypeRelay-Personal-Abbreviations", "1").header("X-TypeRelay-Tab-Actions", "1");
            let request = if path.starts_with("ai/") { request.timeout(Duration::from_secs(100)) } else { request };
            if let Some(body) = body { request.json(body).send() } else { request.send() }
        };
        let mut response = send(credentials)?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED && !credentials.refresh_token.is_empty() {
            *credentials = self.refresh_credentials(credentials)?;
            response = send(credentials)?;
        }
        Self::response(response)
    }
	fn asset_request(&self,credentials:&Credentials,method:reqwest::Method,id:&str,mime:Option<&str>,body:Option<Vec<u8>>)->Result<reqwest::blocking::Response>{
		let mut request=self.client.request(method,format!("{}/api/v2/assets/{id}",credentials.server)).bearer_auth(&credentials.access_token).header("X-TypeRelay-Sync-Protocol","6");
		if let Some(mime)=mime{request=request.header(reqwest::header::CONTENT_TYPE,mime);}
		if let Some(body)=body{request=request.body(body);}
		let response=request.send()?;
		if !response.status().is_success(){let status=response.status();let message=response.text().unwrap_or_default();return Err(ServerError{status:status.as_u16(),message:serde_json::from_str::<Value>(&message).ok().and_then(|value|value["error"].as_str().map(str::to_owned)).unwrap_or_else(||"Asset transfer failed".into())}.into());}
		Ok(response)
	}
	pub fn download_asset(&self, credentials: &Credentials, db: &Database, metadata: &Value) -> Result<()> {
        let id = metadata["id"].as_str().context("Missing asset ID")?;
        ensure!(id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()), "Invalid asset ID");
        let size = metadata["size"].as_u64().context("Missing asset size")?;
        ensure!(size > 0 && size <= 2 * 1048576, "Invalid asset size");
        let sources = metadata["source_urls"].as_array();
        ensure!(metadata["source_urls"].is_null() || sources.is_some_and(|sources| sources.iter().all(Value::is_string)), "Invalid asset sources");
        if let Some((mut cached, bytes)) = db.asset(id)? && bytes.len() == size as usize && format!("{:x}", Sha256::digest(&bytes)) == id {
            if sources.is_none_or(|sources| sources.iter().all(|source| cached["source_urls"].as_array().is_some_and(|values| values.contains(source)))) { return Ok(()); }
            cached["source_urls"] = metadata["source_urls"].clone();
            return db.put_asset(&cached, &bytes, true);
        }
        // Keep the existing cache until replacement bytes pass size and hash verification.
        let mut bytes = Vec::new();
        self.asset_request(credentials, reqwest::Method::GET, id, None, None)?.take(2 * 1048576 + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() == size as usize, "Asset size mismatch");
        ensure!(format!("{:x}", Sha256::digest(&bytes)) == id, "Asset hash mismatch");
        db.put_asset(metadata, &bytes, true)
    }
    fn download_assets(&self, credentials: &Credentials, db: &Database, response: &Value) -> Result<Option<anyhow::Error>> {
        ensure!(response["protocol"] == 6, "Server upgrade required: sync protocol 6");
        for metadata in response["assets"].as_array().into_iter().flatten() {
            if let Err(error) = self.download_asset(credentials, db, metadata) {
                db.apply_restrictions(response)?;
                // Only isolate a broken asset. Authentication, connection and storage failures stop the cycle.
                if error.is::<reqwest::Error>() || error.is::<std::io::Error>() || error.is::<rusqlite::Error>()
                    || error.downcast_ref::<ServerError>().is_some_and(|error| matches!(error.status, 401 | 403 | 426 | 429)) {
                    return Err(error);
                }
                return Ok(Some(error));
            }
        }
        Ok(None)
    }

    fn upload_assets(&self, credentials: &mut Credentials, db: &Database, ids: &[String]) -> Result<()> {
        for ids in ids.chunks(1000) {
            let presence = self.request(credentials, reqwest::Method::POST, "assets/presence", Some(&json!({"ids":ids})))?;
            let missing = presence["missing"].as_array().context("Missing asset presence result")?;
            for id in ids {
                let needs_upload = missing.iter().any(|value| value.as_str() == Some(id.as_str()));
                let Some((metadata, bytes)) = db.asset(id)? else {
                    if needs_upload { return Err(MissingPendingImage.into()); }
                    continue;
                };
                if needs_upload { self.asset_request(credentials, reqwest::Method::PUT, id, metadata["mime_type"].as_str(), Some(bytes))?; }
                let remote = presence["assets"].as_array().and_then(|assets| assets.iter().find(|asset| asset["id"].as_str() == Some(id.as_str())));
                let sources = Database::new_asset_sources(&metadata["source_urls"], remote.map(|asset| &asset["source_urls"]).unwrap_or(&Value::Null));
                if !sources.is_empty() { self.request(credentials, reqwest::Method::PATCH, &format!("assets/{id}/sources"), Some(&json!({"source_urls":sources})))?; }
            }
        }
        Ok(())
    }
    pub fn connect(&self, server: &str, open_browser: bool, app_callback: bool) -> Result<()> {
		self.connect_cancellable(server,open_browser,app_callback,&AtomicBool::new(false))
	}
	pub fn connect_cancellable(&self, server: &str, open_browser: bool, app_callback: bool, cancelled:&AtomicBool) -> Result<()> {
        let _lock = self.lock()?;
        ensure!(!self.path("credentials.json").exists(), "Already connected; disconnect before changing accounts");
        let server = server.trim_end_matches('/');
        let url = url::Url::parse(server)?;
        ensure!(url.scheme() == "https" || (url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))), "Use HTTPS (HTTP is permitted only on loopback)");
        ensure!(url.path() == "/" && url.query().is_none() && url.fragment().is_none() && url.username().is_empty() && url.password().is_none(), "Use the server origin without a path or credentials");
        let mut settings = crate::settings::SettingsStore::open(self.root.join("settings.yml"))?; let prefix=settings.settings.trigger_prefix.clone();settings.save(server,&prefix)?;
        let listener = if app_callback { None } else { let listener = TcpListener::bind("127.0.0.1:0")?; listener.set_nonblocking(true)?; Some(listener) };
        let redirect = listener.as_ref().map(|listener|format!("http://127.0.0.1:{}/callback",listener.local_addr().unwrap().port())).unwrap_or_else(||"typerelay://oauth/callback".into());
        let callback_path = self.path("oauth-callback"); let _ = fs::remove_file(&callback_path);
        let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let state = Uuid::new_v4().simple().to_string();
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let mut authorize = url::Url::parse(&format!("{server}/oauth/authorize"))?;
        authorize.query_pairs_mut().extend_pairs([("client_id", "typerelay-desktop"), ("redirect_uri", &redirect), ("code_challenge", &challenge), ("code_challenge_method", "S256"), ("state", &state), ("device_name", if app_callback { "TypeRelay desktop" } else { "TypeRelay CLI / TUI" }), ("client_type", if app_callback { "desktop" } else { "cli" })]);
        if matches!(std::env::consts::OS, "macos" | "windows" | "linux") { authorize.query_pairs_mut().append_pair("os", std::env::consts::OS); }
        if !open_browser { println!("Open this URL in your browser:\n{authorize}"); }
        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))] let _ = open_browser;
        #[cfg(target_os = "linux")] { if open_browser { std::process::Command::new("xdg-open").arg(authorize.as_str()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn()?; } }
        #[cfg(target_os = "macos")] { if open_browser { std::process::Command::new("open").arg(authorize.as_str()).spawn()?; } }
        #[cfg(target_os = "windows")] { if open_browser { std::process::Command::new("rundll32.exe").args(["url.dll,FileProtocolHandler", authorize.as_str()]).spawn()?; } }
        let deadline = Instant::now() + Duration::from_secs(300);
        loop {
			ensure!(!cancelled.load(Ordering::SeqCst),"Authentication cancelled");
            ensure!(Instant::now() < deadline, "Browser sign-in timed out");
            if app_callback && let Ok(callback) = fs::read_to_string(&callback_path) {
				let _ = fs::remove_file(&callback_path); let Ok(callback) = url::Url::parse(&callback)else{continue;};
				if callback.scheme()!="typerelay"||callback.host_str()!=Some("oauth")||callback.path()!="/callback"{continue;}
                let params:BTreeMap<_,_>=callback.query_pairs().into_owned().collect();
				if params.get("state")!=Some(&state){continue;}
                let tokens = Self::response(self.client.post(format!("{server}/oauth/token")).json(&json!({"grant_type":"authorization_code","client_id":"typerelay-desktop","code":params.get("code"),"redirect_uri":redirect,"code_verifier":verifier})).send()?)?;
				ensure!(!cancelled.load(Ordering::SeqCst),"Authentication cancelled");self.secret(&Credentials { server: server.into(), access_token: tokens["access_token"].as_str().context("Missing token")?.into(), refresh_token: tokens["refresh_token"].as_str().context("Missing token")?.into(), account:tokens["account"].as_str().map(str::to_owned), device:tokens["device"].as_str().map(str::to_owned), user:tokens["user"].as_str().map(str::to_owned) })?;return Ok(());
            }
            let Some(listener)=&listener else {std::thread::sleep(Duration::from_millis(100));continue;};
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let Some(params) = Self::callback(&mut stream, &state, Duration::from_secs(2))? else { continue; };
                    let tokens = Self::response(self.client.post(format!("{server}/oauth/token")).json(&json!({"grant_type":"authorization_code","client_id":"typerelay-desktop","code":params.get("code"),"redirect_uri":redirect,"code_verifier":verifier})).send()?)?;
					ensure!(!cancelled.load(Ordering::SeqCst),"Authentication cancelled");self.secret(&Credentials { server: server.into(), access_token: tokens["access_token"].as_str().context("Missing token")?.into(), refresh_token: tokens["refresh_token"].as_str().context("Missing token")?.into(), account:tokens["account"].as_str().map(str::to_owned), device:tokens["device"].as_str().map(str::to_owned), user:tokens["user"].as_str().map(str::to_owned) })?;
                    stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 37\r\nConnection: close\r\n\r\nTypeRelay connected. Close this tab.\n")?;
                    return Ok(());
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(100)),
                Err(error) => return Err(error.into()),
            }
        }
    }
    pub fn receive_callback(root:&Path,url:&str)->Result<bool>{let callback=url::Url::parse(url)?;if callback.scheme()!="typerelay"||callback.host_str()!=Some("oauth")||callback.path()!="/callback"{return Ok(false);}fs::create_dir_all(root.join("sync"))?;Paths::atomic_write(&root.join("sync/oauth-callback"),url.as_bytes(),false)?;Ok(true)}
    pub fn enroll(&self, name: &str) -> Result<()> {
        let _lock = self.lock()?;
        self.credentials()?;
        Database::open(&self.directory)?.enroll(name)
    }
    pub fn enroll_id(&self, id: &str) -> Result<()> {
        let _lock = self.lock()?;
        self.credentials()?;
        Database::open(&self.directory)?.enroll_id(id)
    }
	pub fn resolve_conflict_as(&self, expected: Option<&Value>, id: &str, library: &str, revision: i64, choice: &str, mut value: Option<Value>) -> Result<Option<String>> {
        ensure!(["local","server","merged"].contains(&choice), "Choose a conflict resolution");
        let _lock = self.lock()?;
        if let Some(expected) = expected { ensure!(crate::drafts::Draft::identity(&self.root)? == *expected, "Connection changed; nothing was sent"); }
        let mut credentials = self.credentials()?;
        let db = Database::open(&self.directory)?;
        let conflict = db.review_conflicts()?.into_iter().find(|row| row["_id"] == id).context("Conflict no longer exists")?;
        ensure!(conflict["library"] == library && conflict["base_revision"] == revision, "Library changed. Review the conflict again.");
        if choice == "merged" {
            let value = value.as_mut().context("Enter the merged record")?;
            let entry = Database::entries(&[json!({"state":"active","trigger":value["trigger"],"title":value["title"],"content":value["content"]})])?.into_iter().next().context("Missing merged record")?;
            if entry.kind == "rich_text" {
                // The editor can change Markdown without refreshing the source record's asset list.
                let rendered = typerelay_core::rich_text::RichText::render(typerelay_core::rich_text::RichRequest { markdown: entry.replace, variables: entry.variables, preview: true, ..Default::default() }).map_err(anyhow::Error::msg)?;
                self.upload_assets(&mut credentials, &db, &rendered.assets)?;
                value["content"]["assets"] = json!(rendered.assets);
            }
        }
        let body = json!({"operation_id":Uuid::new_v4().to_string(),"base_library":library,"base_revision":revision,"choice":choice,"value":value});
        let result = self.request(&mut credentials,reqwest::Method::POST,&format!("conflicts/{id}"),Some(&body))?;
        // The write has committed. Never ask the user to resubmit it if refreshing fails.
        let refresh = (|| -> Result<()> {
            db.apply(&result, None)?;
            let fresh = self.request(&mut credentials, reqwest::Method::GET, "sync?cursor=0", None)?;
            if let Some(error) = self.download_assets(&credentials, &db, &fresh)? { return Err(error); }
            db.apply_pull(&fresh, &db.meta("statistics_identity")?.unwrap_or(Value::Null))
        })();
        Ok(refresh.err().map(|error| {
            let _ = db.set_meta("cursor", &json!(0));
            let _ = Self::trigger(&self.root);
            format!("Conflict resolved. Sync again to refresh local data. {error}")
        }))
    }
    fn legacy(&self, credentials: &mut Credentials, db: &Database) -> Result<()> {
        let Some(pending) = db.meta("legacy_pending")?.filter(|value| !value.is_null()) else { return Ok(()); };
        let operation_id = pending["body"]["operation_id"].as_str().context("Invalid legacy pending operation")?;
        let receipt = self.request(credentials, reqwest::Method::GET, &format!("operations/{operation_id}"), None)?;
        let name = pending["filename"].as_str().context("Missing legacy filename")?;
        let file = db.editor(name)?;
        if receipt["found"] == true {
            if let Some(library) = receipt.get("library") { db.reconcile_legacy(name, library, pending["source"].as_str().context("Missing legacy submission")?, &receipt["versions"])?; }
            else if let Some(remote_id) = receipt["library_id"].as_str() {
                let transaction = rusqlite::Transaction::new_unchecked(&db.connection,rusqlite::TransactionBehavior::Immediate)?;
                db.remap(&file.id, remote_id)?;
                transaction.commit()?;
                db.apply(&receipt, None)?;
            }
        } else if pending["enroll"] == true && !db.synced(&file.id)? { db.enroll_id(&file.id)?; }
        db.set_meta("legacy_pending", &Value::Null)?;
        Ok(())
    }
    pub fn cycle(&self) -> Result<()> {
        let _lock = self.lock()?;
        let mut credentials = self.credentials()?;
        self.cycle_inner(&mut credentials)
    }
    /// Mobile supplies an access token only. Refresh and credential persistence remain in native secure storage.
    pub fn cycle_authenticated(&self, credentials: &mut Credentials) -> Result<()> {
        let _lock = self.lock()?;
        self.cycle_inner(credentials)
    }
    fn send_reviewed(&self, credentials: &mut Credentials, path: &str, body: &Value) -> Result<Value> {
        if body.get("destination_audience").is_some() { return self.request(credentials, reqwest::Method::POST, path, Some(body)); }
        // An older client might have lost the response. Never change the payload of a completed operation.
        let id = body["operation_id"].as_str().context("Missing operation ID")?;
        let receipt = self.request(credentials, reqwest::Method::GET, &format!("operations/{id}"), None)?;
        if receipt["found"] == true { return Ok(receipt); }
        let mut guarded = body.clone();
        guarded["destination_audience"] = json!("personal");
        self.request(credentials, reqwest::Method::POST, path, Some(&guarded))
    }
    fn cycle_inner(&self, credentials: &mut Credentials) -> Result<()> {
        let db = Database::open(&self.directory)?;
        db.cleanup()?;
        self.legacy(credentials, &db)?;
        let cursor = if !db.has_pending()? && db.meta("sync_protocol")? == Some(json!(6)) && db.meta("audience_sync")? == Some(json!(true)) { db.meta("cursor")?.and_then(|value| value.as_u64()).unwrap_or(0) } else { 0 };
        let response = self.request(credentials, reqwest::Method::GET, &format!("sync?cursor={cursor}"), None)?;
        ensure!(response["protocol"] == 6, "Server upgrade required: sync protocol 6");
        let usage_identity = response.get("statistics_identity").filter(|value| value["user"].is_string() && value["account"].is_string()).map(|value| json!({"server":credentials.server,"account":value["account"],"user":value["user"]}));
        if let Some(identity) = &usage_identity {
            ensure!(credentials.account.as_deref().is_none_or(|account| identity["account"] == account) && credentials.user.as_deref().is_none_or(|user| identity["user"] == user), "Sync identity changed. Reconnect before continuing.");
            db.set_meta("statistics_identity", identity)?;
        } else { db.set_meta("statistics_identity", &Value::Null)?; }
        db.retain_usage(usage_identity.as_ref())?;

        let actor = usage_identity.as_ref().unwrap_or(&Value::Null);
        let mut deferred = self.download_assets(credentials, &db, &response)?;
        if deferred.is_none() && let Err(error) = db.apply_pull(&response, actor) {
            // A lost create reply can make a full download count the same library twice.
            // Only the head of the queue could have reached the server without an acknowledgement.
            if !error.is::<crate::database::SnapshotLimit>() { return Err(error); }
            let Some((seq, operation)) = db.next_pending()?.filter(|(_, op)| op["kind"] == "create") else { return Err(error); };
            let operation_id = operation["body"]["operation_id"].as_str().context("Missing enrollment operation ID")?;
            let receipt = self.request(credentials, reqwest::Method::GET, &format!("operations/{operation_id}"), None)?;
            let Some(id) = receipt["library"]["_id"].as_str().filter(|_| receipt["found"] == true) else { return Err(error); };
            let Some(remote) = response["libraries"].as_array().into_iter().flatten().find(|library| library["_id"] == id) else { return Err(error); };
            db.apply(&json!({"library":remote}), Some((seq, &operation)))?;
            db.apply_pull(&response, actor)?;
        }
        if deferred.is_none() {
            db.set_meta("sync_protocol", &json!(6))?;
            db.set_meta("audience_sync", &json!(true))?;
        }
        // Operations queued during network I/O may reference assets that have not been staged.
        let last_seq = db.latest_pending_seq()?;
        let mut previous = 0;
        let mut blocked = BTreeSet::new();
        while let Some((seq, mut operation)) = db.next_pending_after(previous)? && seq <= last_seq {
            previous = seq;
            let id = operation["library"].as_str().context("Missing library")?.to_owned();
            let assets = db.pending_asset_ids(seq)?;
            if deferred.is_some() {
                // Library revisions are serial. A skipped move or merge blocks both sides and all later dependents.
                let independent = operation["kind"] == "edit" && !blocked.contains(&id) && assets.is_empty()
                    && operation["body"]["changes"].as_array().is_some_and(|rows| rows.iter().all(|row| row["value"]["content"].is_object()))
                    && db.library(&id).is_ok_and(|library| library["state"] == "active" && library["permissions"]["read"] == true && library["permissions"]["edit"] == true);
                if !independent {
                    blocked.extend(Database::operation_libraries(&operation).map(str::to_owned));
                    continue;
                }
            }
            let result = (|| -> Result<Value> {
                self.upload_assets(credentials, &db, &assets)?;
                if operation["kind"] == "merge_synced" {
                    if operation.get("trash_body").is_none() {
                        let moved = self.send_reviewed(credentials, "snippets/batch", &operation["move_body"])?;
                        let source = operation["source"].as_str().context("Missing merge source")?;
                        let library = moved["libraries"].as_array().and_then(|rows| rows.iter().find(|library| library["_id"] == source)).context("Merge response omitted source library")?;
                        let remaining = library["records"].as_array().context("Merge response omitted source records")?;
                        if remaining.iter().any(|record| record["state"] == "active") {
                            db.record_failed_operation(&operation, "The selected snippets moved. The source library still contains snippets and was kept.")?;
                            return Ok(moved);
                        }
                        db.apply(&moved, None)?;
                        operation["trash_body"] = json!({"operation_id":operation["trash_operation_id"],"target":{"type":"library","id":source,"library":source,"revision":library["revision"]},"action":"trash"});
                        db.connection.execute("UPDATE outbox SET operation=?2 WHERE seq=?1", rusqlite::params![seq,operation.to_string()])?;
                    }
                    return self.request(credentials, reqwest::Method::POST, "trash/action", Some(&operation["trash_body"]));
                }
                let path = match operation["kind"].as_str() {
                    Some("personal") => format!("snippets/{}/personal-abbreviation", operation["snippet"].as_str().context("Missing snippet")?),
                    Some("create") => "libraries".into(),
                    Some("edit" | "merge_local") => format!("libraries/{id}/snippets"),
                    Some("trash") => "trash/action".into(),
                    Some("batch") => "snippets/batch".into(),
                    Some("resolve") => format!("conflicts/{}", operation["conflict"].as_str().context("Missing conflict")?),
                    _ => anyhow::bail!("Unknown pending operation"),
                };
                if matches!(operation["kind"].as_str(), Some("edit" | "merge_local")) || operation["body"]["action"] == "move" {
                    return self.send_reviewed(credentials, &path, &operation["body"]);
                }
                self.request(credentials, reqwest::Method::POST, &path, Some(&operation["body"]))
            })();
            match result {
                Ok(mut result) => {
                    if deferred.is_some() {
                        // Receipts include the current library. Replay the same operation later if that too needs the missing image.
                        if let Some(fields) = result.as_object_mut() { fields.remove("cursor"); }
                        let records = result["library"]["records"].as_array().map(Vec::as_slice).unwrap_or_default();
                        for asset in Database::record_assets(records) {
                            if db.asset(asset)?.is_none_or(|(_, bytes)| format!("{:x}", Sha256::digest(bytes)) != asset) {
                                blocked.insert(id.clone());
                                break;
                            }
                        }
                        if blocked.contains(&id) { db.apply_restrictions(&result)?; continue; }
                    }
                    if let Err(error) = db.apply(&result, Some((seq, &operation))) {
                        // Rebuilding other pending projections can expose a missing local image too.
                        if deferred.is_none() || !error.is::<crate::database::MissingSnapshotImage>() { return Err(error); }
                        db.apply_restrictions(&result)?;
                        blocked.insert(id);
                    }
                }
                Err(error) => {
                    let message = error.to_string();
                    if ServerError::rejected(&error) || error.is::<MissingPendingImage>() {
                        let transaction = rusqlite::Transaction::new_unchecked(&db.connection,rusqlite::TransactionBehavior::Immediate)?;
                        db.reject_pending(seq, &operation, &message)?;
                        db.set_meta("cursor", &json!(0))?; // Retry the rollback even if the next pull fails.
                        transaction.commit()?;
                        // Full refresh rolls back rejected optimistic moves on both sides.
                        if deferred.is_none() {
                            let fresh = self.request(credentials, reqwest::Method::GET, "sync?cursor=0", None)?;
                            deferred = self.download_assets(credentials, &db, &fresh)?;
                            if deferred.is_none() { db.apply_pull(&fresh, actor)?; }
                        }
                    } else { return Err(error); }
                }
            }
        }
        if last_seq > 0 && deferred.is_none() {
            let cursor = if !db.has_pending()? && db.meta("sync_protocol")? == Some(json!(6)) { db.meta("cursor")?.and_then(|value| value.as_u64()).unwrap_or(0) } else { 0 };
            let response = self.request(credentials, reqwest::Method::GET, &format!("sync?cursor={cursor}"), None)?;
            deferred = self.download_assets(credentials, &db, &response)?;
            if deferred.is_none() { db.apply_pull(&response, actor)?; }
        }
        if let Some(identity) = usage_identity {
            loop {
                let events = db.pending_usage(&identity)?; if events.is_empty() { break; }
                match self.request(credentials, reqwest::Method::POST, "statistics/events", Some(&json!({"identity":identity,"events":events}))) {
                    Ok(result) => { let ids: Vec<Value> = ["accepted", "discarded"].iter().flat_map(|key| result[key].as_array().into_iter().flatten().cloned()).collect(); if ids.is_empty() { break; } db.acknowledge_usage(&ids)?; }
                    Err(error) => { eprintln!("TypeRelay statistics upload deferred: {error}"); break; }
                }
            }
        }
        if let Some(error) = deferred { return Err(error); }
        let conflicts = db.meta("conflicts")?.and_then(|value|value.as_array().map(Vec::len)).unwrap_or(0);
        Paths::atomic_write(&self.path("status"), format!("Synced. {conflicts} conflicts. {} Resolve: {}/", db.meta("last_failure")?.and_then(|value|value.as_str().map(str::to_owned)).unwrap_or_default(), credentials.server).as_bytes(), false)?;
        Ok(())
    }
    pub fn disconnect(&self) -> Result<()> {
        let _lock = self.lock()?;
        let mut credentials=self.credentials().ok();
        if let Some(value)=credentials.as_mut(){let _=self.request(value,reqwest::Method::DELETE,"connection",None);}
        let db = Database::open(&self.directory)?;
        let transaction = rusqlite::Transaction::new_unchecked(&db.connection,rusqlite::TransactionBehavior::Immediate)?;
        let libraries:Vec<String>=db.libraries()?.into_iter().filter_map(|library|library["_id"].as_str().map(str::to_owned)).filter(|id|db.synced(id).unwrap_or(false)).collect();
        db.connection.execute("DELETE FROM library_asset_sources WHERE library IN (SELECT id FROM base_libraries)", [])?;
        // A hash-wide source may belong to the departing actor even if the asset originally came from this device.
        db.connection.execute("UPDATE assets SET source_urls=(SELECT json_group_array(value) FROM (
            SELECT DISTINCT source.value FROM library_asset_sources binding, json_each(binding.urls) source WHERE binding.asset=assets.id LIMIT 10
        )) WHERE source_urls<>'[]'", [])?;
        db.detach_pending()?;
        for id in &libraries { db.restore_local_trash(id)?; }
        db.connection.execute("UPDATE libraries SET synced=0,version=version+1 WHERE synced=1", [])?;
        db.cleanup_inner()?;
        let previous = db.meta("statistics_identity")?.unwrap_or(Value::Null);
        db.set_meta("statistics_identity", &Value::Null)?;
        db.set_meta("conflicts", &json!([]))?;
        db.retain_usage(None)?;
        db.set_meta("cursor", &json!(0))?;
        db.set_meta("personal_abbreviations", &json!([]))?; db.set_meta("personal_capability", &Value::Null)?;
        db.connection.execute("DELETE FROM meta WHERE key LIKE 'personal_rejected:%'", [])?;
        if !libraries.is_empty() {
            let mut accounts = db.detached_accounts()?;
            let mut detached = json!({"libraries":libraries});
            if let Some(credentials) = credentials {
                let verified = previous["server"] == credentials.server && credentials.account.as_deref().is_none_or(|account| previous["account"] == account);
                detached["server"] = json!(credentials.server);
                detached["account"] = json!(credentials.account.as_deref().or_else(|| previous["account"].as_str().filter(|_| verified)));
                detached["user"] = json!(credentials.user.as_deref().or_else(|| previous["user"].as_str().filter(|_| verified)));
            }
            accounts.push(detached);
            db.set_meta("detached", &Value::Array(accounts))?;
        }
        transaction.commit()?;
        match fs::remove_file(self.path("credentials.json")){Ok(())=>(),Err(error)if error.kind()==ErrorKind::NotFound=>(),Err(error)=>return Err(error.into())}
        Ok(())
    }
    pub fn editable(_root: &Path, directory: &Path, name: &str) -> Result<()> { let db = Database::open(directory)?; db.editable(&db.editor(name)?.id) }
    pub fn trigger(root: &Path) -> Result<()> {
        ensure!(root.join("sync/credentials.json").exists(), "Connect first: typerelay connect --server URL");
        Paths::atomic_write(&root.join("sync/request"), Uuid::new_v4().to_string().as_bytes(), false)
    }
    /// Doubling retry delay after failed cycles: 30 s, 60 s, 120 s, 240 s, then capped at 5 minutes. Zero until the first failure.
    fn failure_backoff(failures: u32) -> Duration { if failures == 0 { Duration::ZERO } else { Duration::from_secs(30u64.saturating_mul(1u64 << (failures - 1).min(4))).min(Duration::from_secs(300)) } }
    pub fn worker(root: PathBuf, directory: PathBuf) {
        std::thread::spawn(move || {
            let Ok(sync) = Self::new(root, directory) else { return; };
            let Ok(leader) = fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).open(sync.path("leader.lock")) else { return; };
            while leader.try_lock_exclusive().is_err() { std::thread::sleep(Duration::from_millis(500)); }
            let mut last = Instant::now() - Duration::from_secs(31);
            let mut failures = 0u32;
            let mut cleanup = Instant::now() - Duration::from_secs(3601);
            let mut request = Vec::new();
            loop {
                std::thread::sleep(Duration::from_millis(500));
                let Ok(db) = Database::open(&sync.directory) else { continue; };
                if cleanup.elapsed() > Duration::from_secs(3600) { let _ = db.cleanup(); cleanup = Instant::now(); }
                if !sync.path("credentials.json").exists() { continue; }
                let next = fs::read(sync.path("request")).unwrap_or_default();
                let pending = db.has_pending().unwrap_or(false);
                // After a failed cycle the pending fast path is suspended and retries back off exponentially, so one queued operation cannot re-run a full cycle every 2 seconds.
                if next != request || last.elapsed() >= Duration::from_secs(30).max(Self::failure_backoff(failures)) || (pending && failures == 0 && last.elapsed() >= Duration::from_secs(2)) {
                    request = next;
                    let result = sync.cycle();
                    if let Err(error) = &result && !error.to_string().contains("Sync already running") { let _ = Paths::atomic_write(&sync.path("status"), format!("Sync: {error:#}").as_bytes(), false); }
                    failures = match result { Ok(()) => 0, Err(error) => if error.to_string().contains("Sync already running") { failures } else { failures.saturating_add(1) } };
                    last = Instant::now();
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn read_request(stream: impl Read) -> std::io::Result<(String, Vec<u8>)> {
        use std::io::BufRead;
        let mut request = std::io::BufReader::new(stream);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            if request.read_line(&mut headers)? == 0 { return Err(ErrorKind::UnexpectedEof.into()); }
        }
        let size = headers.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").map(|value| value.trim().parse().unwrap())).unwrap_or(0);
        let mut body = vec![0; size];
        request.read_exact(&mut body)?;
        Ok((headers, body))
    }

    #[test]
    fn mock_server_rejects_truncated_requests() {
        for request in ["", "GET / HTTP/1.1\r\n", "POST / HTTP/1.1\r\nContent-Length: 3\r\n\r\nab"] {
            assert_eq!(read_request(request.as_bytes()).unwrap_err().kind(), ErrorKind::UnexpectedEof);
        }
    }

    #[test]
    fn refresh_reuses_the_persisted_request_after_lost_reply_and_failed_save() {
        let root = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let start = || Sync::new(root.path().into(), root.path().join("snippets")).unwrap();
        let sync = start();
        sync.secret(&Credentials { server, access_token:"access-0".into(), refresh_token:"refresh-0".into(), account:Some("team".into()), device:Some("device".into()), user:Some("alice".into()) }).unwrap();
        let path = sync.path("credentials.json");
        let backup = sync.path("credentials.saved");
        let worker = std::thread::spawn({
            let (path, backup) = (path.clone(), backup.clone());
            move || {
                let mut committed_request = Value::Null;
                for step in 0..10 {
                    let (mut stream, _) = listener.accept().unwrap();
                    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                    let (headers, body) = read_request(&stream).unwrap();
                    let (status, reply) = match step {
                        1 | 3 | 5 | 8 => {
                            assert!(headers.starts_with("POST /oauth/token "));
                            let request: Value = serde_json::from_slice(&body).unwrap();
                            let id = request["refresh_request_id"].as_str().unwrap();
                            assert_eq!(id.len(), 64);
                            assert!(id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
                            let stored: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                            assert_eq!(stored["refresh_request_id"], id);
                            #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600); }
                            let generation = usize::from(step == 8);
                            assert_eq!(request, json!({"client_id":"typerelay-desktop","grant_type":"refresh_token","refresh_token":format!("refresh-{generation}"),"refresh_request_id":id}));
                            if step == 1 {
                                committed_request = request;
                                continue;
                            }
                            if step == 8 { assert_ne!(request["refresh_request_id"], committed_request["refresh_request_id"]); }
                            else { assert_eq!(request, committed_request); }
                            if step == 3 {
                                // Force the atomic replacement to fail after the server has issued tokens.
                                fs::rename(&path, &backup).unwrap();
                                fs::create_dir(&path).unwrap();
                            }
                            ("200 OK", json!({"access_token":format!("access-{}", generation + 1),"refresh_token":format!("refresh-{}", generation + 1),"account":"team","device":"device","user":"alice"}))
                        }
                        _ => {
                            assert!(headers.starts_with("GET /api/v2/sync "));
                            let token = match step { 6 | 7 => "access-1", 9 => "access-2", _ => "access-0" };
                            assert!(headers.contains(&format!("authorization: Bearer {token}\r\n")));
                            (if step == 6 || step == 9 { "200 OK" } else { "401 Unauthorized" }, json!({}))
                        }
                    };
                    let reply = reply.to_string();
                    write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len()).unwrap();
                }
            }
        });
        let request = |sync: &Sync, credentials: &mut Credentials| sync.request(credentials, reqwest::Method::GET, "sync", None);
        assert!(request(&sync, &mut sync.credentials().unwrap()).is_err());
        let pending = sync.stored_credentials().unwrap().refresh_request_id.unwrap();
        drop(sync);

        let sync = start();
        let mut credentials = sync.credentials().unwrap();
        assert!(request(&sync, &mut credentials).is_err());
        assert_eq!(credentials.access_token, "access-0");
        assert_eq!(credentials.refresh_token, "refresh-0");
        fs::remove_dir(&path).unwrap();
        fs::rename(backup, &path).unwrap();
        assert_eq!(sync.stored_credentials().unwrap().refresh_request_id, Some(pending));

        request(&sync, &mut credentials).unwrap();
        assert_eq!(credentials.access_token, "access-1");
        assert_eq!(sync.credentials().unwrap().refresh_token, "refresh-1");
        assert!(sync.stored_credentials().unwrap().refresh_request_id.is_none());
        request(&sync, &mut credentials).unwrap();
        assert_eq!(credentials.access_token, "access-2");
        assert_eq!(sync.credentials().unwrap().refresh_token, "refresh-2");
        assert!(sync.stored_credentials().unwrap().refresh_request_id.is_none());
        worker.join().unwrap();
    }

    #[test]
    fn forbidden_refresh_leaves_the_edit_queued() {
        let root = tempfile::tempdir().unwrap();
        let sync = Sync::new(root.path().into(), root.path().join("snippets")).unwrap();
        let db = Database::open(&sync.directory).unwrap();
        let id = "0123456789abcdef01234567";
        let library = json!({"_id":id,"name":"Mine","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]});
        let initial = json!({"protocol":6,"cursor":1,"libraries":[library],"accessible":[id],"assets":[],"conflicts":[]});
        db.apply(&initial, None).unwrap();
        db.edit(&db.editor_id(id).unwrap(), None, Some(crate::config::Match { trigger:"test".into(), replace:"keep me".into(), ..Default::default() })).unwrap();
        let pending = db.pending().unwrap();
        assert_eq!(pending.len(), 1);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        sync.secret(&Credentials { server, access_token:"access".into(), refresh_token:"refresh".into(), account:None, device:None, user:None }).unwrap();
        let worker = std::thread::spawn(move || {
            for (path, status, body) in [("GET /api/v2/sync", "200 OK", initial), ("POST /api/v2/libraries/", "401 Unauthorized", json!({})), ("POST /oauth/token", "403 Forbidden", json!({}))] {
                let (mut stream, _) = listener.accept().unwrap();
                let (headers, _) = read_request(&stream).unwrap();
                assert!(headers.starts_with(path));
                let body = body.to_string();
                write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let error = sync.cycle().unwrap_err();
        assert!(error.to_string().contains("HTTP 403"), "{error:#}");
        assert_eq!(db.pending().unwrap(), pending);
        assert!(db.recovery().unwrap().is_empty());
        assert!(sync.stored_credentials().unwrap().refresh_request_id.is_some());
        worker.join().unwrap();
    }

    #[test]
    fn refresh_rejects_changed_account_device_or_user_before_storing_tokens() {
        for field in ["account", "device", "user"] {
            let root = tempfile::tempdir().unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let server = format!("http://{}", listener.local_addr().unwrap());
            let sync = Sync::new(root.path().into(), root.path().join("snippets")).unwrap();
            let credentials = Credentials { server, access_token:"access".into(), refresh_token:"refresh".into(), account:Some("team".into()), device:Some("device".into()), user:Some("alice".into()) };
            sync.secret(&credentials).unwrap();
            let worker = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let (headers, _) = read_request(&stream).unwrap();
                assert!(headers.starts_with("POST /oauth/token "));
                let mut response = json!({"access_token":"new-access","refresh_token":"new-refresh"});
                response[field] = json!("other");
                let response = response.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            });
            let error = sync.refresh_credentials(&credentials).err().unwrap();
            assert_eq!(error.to_string(), "Connection changed; reconnect before continuing");
            let stored = sync.stored_credentials().unwrap();
            assert!(stored.refresh_request_id.is_some());
            assert_eq!(stored.credentials.access_token, "access");
            assert_eq!(stored.credentials.refresh_token, "refresh");
            worker.join().unwrap();
        }
    }

    #[test]
    fn legacy_image_sources_fit_the_servers_remaining_capacity() {
        let mut local = vec![json!("ftp://images.test/a"), json!("https://"), json!(format!("https://images.test/{}", "a".repeat(2048)))];
        for index in 0..12 { local.push(json!(format!("https://images.test/{index}"))); }
        local.insert(5, local[4].clone());
        let local = Value::Array(local);
        let first = Database::new_asset_sources(&local, &Value::Null);
        assert_eq!(first.len(), 10);
        assert_eq!(first.last(), Some(&"https://images.test/9"));
        let remote = json!(&first[..9]);
        assert_eq!(Database::new_asset_sources(&local, &remote), ["https://images.test/9"]);
        assert!(Database::new_asset_sources(&local, &json!(first)).is_empty());
    }

    #[test]
    fn rejected_asset_preserves_dependent_edits_and_sends_unrelated_edits() {
        use crate::config::Match;
        let root = tempfile::tempdir().unwrap(); let directory = root.path().join("snippets");
        let db = Database::open(&directory).unwrap();
        let id = "0123456789abcdef01234567";
        let mut remote = json!({"_id":id,"name":"Mine","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000001","trigger":"one","content":{"version":1,"type":"plain_text","text":"Original"},"revision":1,"state":"active","position":0}]});
        db.apply(&json!({"libraries":[remote]}), None).unwrap();
        let bytes = b"local asset bytes"; let asset = format!("{:x}", Sha256::digest(bytes));
        db.put_asset(&json!({"id":asset,"mime_type":"image/png","source_urls":[]}), bytes, false).unwrap();
        let entry = |trigger: &str, text: &str| Match { trigger:trigger.into(), replace:text.into(), ..Default::default() };
        let file = db.edit(&db.editor_id(id).unwrap(), Some(0), Some(entry("one", "Earlier edit"))).unwrap();
        let file = db.edit(&file, None, Some(Match { kind:"rich_text".into(), ..entry("image", &format!("![](typerelay-asset:{asset})")) })).unwrap();
        let file = db.edit(&file, Some(0), Some(entry("one", "Later independent edit"))).unwrap();
        db.edit(&file, Some(1), Some(entry("image", "Dependent edit"))).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap(); let server = format!("http://{}", listener.local_addr().unwrap());
        let worker = std::thread::spawn(move || {
            for index in 0..7 {
                let (mut stream, _) = listener.accept().unwrap(); stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let (headers, body) = read_request(&stream).unwrap();
                let path = headers.lines().next().unwrap().split_whitespace().take(2).collect::<Vec<_>>().join(" ");
                let (status, response) = match index {
                    0 | 4 | 6 => { assert!(path.starts_with("GET /api/v2/sync?")); ("200 OK", json!({"protocol":6,"cursor":remote["revision"],"libraries":[remote],"accessible":[id],"assets":[],"conflicts":[]})) },
                    1 | 5 => {
                        assert_eq!(path, format!("POST /api/v2/libraries/{id}/snippets"));
                        let body: Value = serde_json::from_slice(&body).unwrap();
                        assert_eq!(body["changes"].as_array().unwrap().len(), 1);
                        let change = &body["changes"][0];
                        let revision = if index == 1 { 1 } else { 2 };
                        assert_eq!(body["base_revision"], revision);
                        assert_eq!(change["base_revision"], revision);
                        assert_eq!(change["value"]["content"]["text"], if index == 1 { "Earlier edit" } else { "Later independent edit" });
                        remote["records"][0]["content"] = change["value"]["content"].clone();
                        remote["records"][0]["revision"] = json!(revision + 1);
                        remote["revision"] = json!(revision + 1);
                        ("200 OK", json!({"library":remote,"conflicts":[]}))
                    },
                    2 => { assert_eq!(path,"POST /api/v2/assets/presence"); assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["ids"], json!([asset])); ("200 OK", json!({"missing":[asset],"assets":[]})) },
                    3 => { assert_eq!(path,format!("PUT /api/v2/assets/{asset}")); assert_eq!(body, bytes); ("413 Content Too Large", json!({"error":"Image storage is full"})) },
                    _ => unreachable!(),
                };
                let body = response.to_string(); write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
        });
        let sync = Sync::new(root.path().into(), directory).unwrap();
        let mut credentials = Credentials { user:None, server, access_token:"access".into(), refresh_token:String::new(), account:None, device:None };
        sync.cycle_authenticated(&mut credentials).unwrap();
        worker.join().unwrap();
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.editor_id(id).unwrap().entries[0].replace, "Later independent edit");
        let recovery = db.recovery().unwrap();
        assert_eq!(recovery.len(), 2);
        assert_eq!(recovery[0]["data"]["value"]["content"]["assets"].as_array().unwrap().len(), 1);
        assert_eq!(recovery[1]["data"]["value"]["content"]["text"], "Dependent edit");
    }
    #[test]
    fn assets_for_edits_queued_during_sync_are_staged_next_cycle() {
        use crate::config::Match;
        let root = tempfile::tempdir().unwrap(); let directory = root.path().join("snippets");
        let db = Database::open(&directory).unwrap();
        let id = "0123456789abcdef01234567";
        let mut remote = json!({"_id":id,"name":"Mine","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000001","trigger":"one","content":{"version":1,"type":"plain_text","text":"Original"},"revision":1,"state":"active","position":0}]});
        db.apply(&json!({"libraries":[remote]}), None).unwrap();
        db.edit(&db.editor_id(id).unwrap(), Some(0), Some(Match { trigger:"one".into(), replace:"Edited".into(), ..Default::default() })).unwrap();
        let bytes = b"local asset bytes"; let asset = format!("{:x}", Sha256::digest(bytes));
        db.put_asset(&json!({"id":asset,"mime_type":"image/png","source_urls":[]}), bytes, false).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap(); let server = format!("http://{}", listener.local_addr().unwrap());
        let worker_directory = directory.clone();
        let worker = std::thread::spawn(move || {
            for index in 0..8 {
                let (mut stream, _) = listener.accept().unwrap(); stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let (headers, body) = read_request(&stream).unwrap();
                let path = headers.lines().next().unwrap().split_whitespace().take(2).collect::<Vec<_>>().join(" ");
                let result = match index {
                    0 | 2 | 3 | 7 => { assert!(path.starts_with("GET /api/v2/sync?")); json!({"protocol":6,"cursor":remote["revision"],"libraries":[remote],"accessible":[id],"assets":[],"conflicts":[]}) },
                    1 | 6 => {
                        assert_eq!(path, format!("POST /api/v2/libraries/{id}/snippets"));
                        let body: Value = serde_json::from_slice(&body).unwrap();
                        let change = &body["changes"][0];
                        if index == 1 {
                            let db = Database::open(&worker_directory).unwrap();
                            db.edit(&db.editor_id(id).unwrap(), None, Some(Match { trigger:"image".into(), kind:"rich_text".into(), replace:format!("New ![](typerelay-asset:{asset})"), ..Default::default() })).unwrap();
                            remote["records"][0]["content"] = change["value"]["content"].clone();
                            remote["records"][0]["revision"] = json!(2);
                            remote["revision"] = json!(2);
                        } else {
                            assert_eq!(change["value"]["content"]["assets"], json!([asset]));
                            remote["records"].as_array_mut().unwrap().push(json!({"id":change["id"],"trigger":"image","content":change["value"]["content"],"revision":1,"state":"active","position":1}));
                            remote["revision"] = json!(3);
                        }
                        json!({"library":remote,"conflicts":[]})
                    },
                    4 => { assert_eq!(path,"POST /api/v2/assets/presence"); assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["ids"], json!([asset])); json!({"missing":[asset],"assets":[]}) },
                    5 => { assert_eq!(path,format!("PUT /api/v2/assets/{asset}")); assert_eq!(body, bytes); json!({}) },
                    _ => unreachable!(),
                };
                let body = result.to_string(); write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
        });
        let sync = Sync::new(root.path().into(), directory).unwrap();
        let mut credentials = Credentials { user:None, server, access_token:"access".into(), refresh_token:String::new(), account:None, device:None };
        sync.cycle_authenticated(&mut credentials).unwrap();
        assert_eq!(db.pending_count().unwrap(), 1);
        sync.cycle_authenticated(&mut credentials).unwrap();
        worker.join().unwrap();
        assert!(!db.has_pending().unwrap());
        assert!(db.recovery().unwrap().is_empty());
        assert_eq!(db.editor_id(id).unwrap().entries.len(), 2);
    }
    #[test]
    fn rejected_edit_is_recovered_and_fresh_assets_download_before_apply() {
        let root=tempfile::tempdir().unwrap(); let directory=root.path().join("snippets"); let db=Database::open(&directory).unwrap();
        let id="0123456789abcdef01234567"; let snippet="snippet-0000000001";
        let source = "$task-router{{key:tab}}";
        let rejection = "Use a variable name such as {{name}}, {{key:enter}}, or {{cursor:here}}";
        let library=json!({"_id":id,"name":"Mine","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":snippet,"trigger":"str","title":"","content":{"version":1,"type":"plain_text","text":"$task-router"},"revision":1,"state":"active","position":0}]});
        let initial=json!({"protocol":6,"cursor":1,"libraries":[library],"accessible":[id],"assets":[],"conflicts":[]});
        db.apply(&initial, None).unwrap();
        let file = db.editor_id(id).unwrap();
        let edited = db.edit(&file, Some(0), Some(crate::config::Match { trigger: "str".into(), kind: "template".into(), replace: source.into(), ..Default::default() })).unwrap();
        assert_eq!(edited.entries[0].replace, source);
        let mut bytes=std::io::Cursor::new(Vec::new()); image::RgbaImage::from_pixel(1,1,image::Rgba([0,0,0,255])).write_to(&mut bytes,image::ImageFormat::Png).unwrap(); let bytes=bytes.into_inner(); let asset=format!("{:x}",Sha256::digest(&bytes));
        let mut fresh=initial.clone(); fresh["cursor"]=json!(2); fresh["assets"]=json!([{"id":asset,"mime_type":"image/png","size":bytes.len(),"width":1,"height":1,"animated":false,"source_urls":[]}]);
        fresh["libraries"][0]["records"].as_array_mut().unwrap().push(json!({"id":"snippet-0000000002","trigger":"image","title":"","content":{"version":2,"type":"rich_text","markdown":format!("![](typerelay-asset:{asset})"),"assets":[asset]},"revision":1,"state":"active","position":1}));
        let listener=TcpListener::bind("127.0.0.1:0").unwrap(); let server=format!("http://{}",listener.local_addr().unwrap());
        let worker=std::thread::spawn(move||{
            for index in 0..6 {
                let (mut stream,_)=listener.accept().unwrap(); stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap(); let mut headers=Vec::new(); let mut byte=[0];
                while !headers.ends_with(b"\r\n\r\n") {stream.read_exact(&mut byte).unwrap();headers.push(byte[0]);}
                let headers=String::from_utf8(headers).unwrap(); let length=headers.lines().find_map(|line|line.to_lowercase().strip_prefix("content-length: ").and_then(|length|length.parse::<usize>().ok())).unwrap_or(0);let mut request = vec![0; length]; stream.read_exact(&mut request).unwrap();
                let (status,mime,body)=match index {0=>("200 OK","application/json",initial.to_string().into_bytes()),1=>{assert!(headers.starts_with("POST /api/v2/libraries/"));
                    assert!(headers.to_lowercase().contains("x-typerelay-tab-actions: 1"));
                    let request: Value = serde_json::from_slice(&request).unwrap();
                    assert_eq!(request["changes"][0]["value"]["content"]["type"], "template");
                    assert_eq!(request["changes"][0]["value"]["content"]["text"], source);
                    ("422 Unprocessable Entity","application/json",json!({"error":rejection}).to_string().into_bytes())},
                    2 => ("503 Unavailable","application/json",json!({"error":"Refresh failed"}).to_string().into_bytes()),
                    3 => {
                        assert!(headers.starts_with("GET /api/v2/sync?cursor=0 "));
                        ("200 OK","application/json",fresh.to_string().into_bytes())
                    },
                    4 => {assert!(headers.starts_with("GET /api/v2/assets/"));("200 OK","image/png",bytes.clone())},_=>("200 OK","application/json",fresh.to_string().into_bytes())};
                write!(stream,"HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).unwrap();stream.write_all(&body).unwrap();
            }
        });
        let sync=Sync::new(root.path().into(),directory.clone()).unwrap(); sync.secret(&Credentials{user:None,server,access_token:"access".into(),refresh_token:"".into(),account:None,device:None}).unwrap();
        let expected_reason = format!("Server 422: {rejection}");
        assert!(sync.cycle().unwrap_err().to_string().contains("Refresh failed"));
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(0)));
        for _ in 0..2 {
            sync.cycle().unwrap();
            assert_eq!(db.latest_recovery_failure().unwrap(), (Some(expected_reason.clone()), Some(expected_reason.clone()), true));
        }
        worker.join().unwrap();
        assert!(db.pending().unwrap().is_empty());
        assert!(db.asset(&asset).unwrap().is_some());
        assert_eq!(db.editor_id(id).unwrap().entries[0].replace, "$task-router");
        let rows = db.recovery().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["data"]["value"]["content"]["text"], source);
        assert_eq!(rows[0]["reason"], expected_reason);
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(2)));
        assert_eq!(db.meta("last_failure").unwrap(), Some(json!(expected_reason)));
        db.dismiss_recovery(rows[0]["id"].as_str().unwrap()).unwrap();
        assert_eq!(db.meta("last_failure").unwrap(), None);
    }
    #[test]
    fn idle_sync_pulls_once_and_still_uploads_usage() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let db = Database::open(&directory).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let identity = json!({"server":server,"account":"team","user":"alice"});
        let event = Database::usage_event("library", "snippet", false, "insert", "mobile", 3);
        db.queue_usage(&identity, &event).unwrap();
        let worker = std::thread::spawn(move || {
            for (path, response) in [
                ("GET /api/v2/sync?cursor=0 ", json!({"protocol":6,"cursor":5,"libraries":[],"statistics_identity":{"account":"team","user":"alice"}})),
                ("POST /api/v2/statistics/events ", json!({"accepted":[event["event_id"]]})),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut headers = Vec::new();
                let mut byte = [0];
                while !headers.ends_with(b"\r\n\r\n") { stream.read_exact(&mut byte).unwrap(); headers.push(byte[0]); }
                let headers = String::from_utf8(headers).unwrap();
                assert!(headers.starts_with(path));
                if path.starts_with("POST") {
                    let length = headers.to_lowercase().lines().find_map(|line| line.strip_prefix("content-length: ").and_then(|value| value.parse().ok())).unwrap();
                    let mut body = vec![0; length];
                    stream.read_exact(&mut body).unwrap();
                    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["events"][0], event);
                }
                let body = response.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let sync = Sync::new(root.path().into(), directory).unwrap();
        sync.cycle_authenticated(&mut Credentials { server, access_token:"test".into(), refresh_token:String::new(), account:None, device:None, user:None }).unwrap();
        assert!(db.pending_usage(&identity).unwrap().is_empty());
        worker.join().unwrap();
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(5)));
        assert!(root.path().join("sync/status").exists());
    }

    #[test]
    fn personal_offline_reconnect_preserves_conflicts_and_recovers_rejected_values() {
        for rejected in [false,true] {
            let root=tempfile::tempdir().unwrap(); let directory=root.path().join("snippets"); let db=Database::open(&directory).unwrap();
            let id="0123456789abcdef01234567"; let snippet="personal-snippet-0001";
            let library=json!({"_id":id,"name":"Shared","shared":true,"revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":snippet,"trigger":"tw","title":"Shared","content":{"version":1,"type":"plain_text","text":"Shared"},"revision":1,"state":"active","position":0}]});
            let initial=json!({"protocol":6,"cursor":1,"libraries":[library],"accessible":[id],"capabilities":{"personal_abbreviations":1},"personal_abbreviations":[],"assets":[],"conflicts":[]});
            db.apply(&initial,None).unwrap(); db.personal_edit(id,snippet,Some("offline"),0,None).unwrap();
            let listener=TcpListener::bind("127.0.0.1:0").unwrap(); let server=format!("http://{}",listener.local_addr().unwrap());
            let operation=db.pending().unwrap()[0].1["body"]["operation_id"].clone();
            let worker=std::thread::spawn(move || {
                let mut latest=initial.clone(); latest["personal_abbreviations"]=json!([{"snippet":snippet,"trigger":"server","revision":1,"conflicts":[]}]);
                if rejected { latest["libraries"][0]["permissions"]["edit"]=json!(false); }
                let count=if rejected {4} else {3};
                for index in 0..count {
                    let (mut stream,_)=listener.accept().unwrap(); let mut bytes=Vec::new(); let mut byte=[0];
                    while !bytes.ends_with(b"\r\n\r\n") { stream.read_exact(&mut byte).unwrap(); bytes.push(byte[0]); }
                    let headers=String::from_utf8(bytes).unwrap();
                    assert!(headers.to_lowercase().contains("x-typerelay-personal-abbreviations: 1"));
                    let length=headers.lines().find_map(|line|line.to_lowercase().strip_prefix("content-length: ").and_then(|value|value.parse::<usize>().ok())).unwrap_or(0);
                    let mut body=vec![0;length]; stream.read_exact(&mut body).unwrap();
                    let (status,response)=if index==1 {
                        assert!(headers.starts_with(&format!("POST /api/v2/snippets/{snippet}/personal-abbreviation ")));
                        let body:Value=serde_json::from_slice(&body).unwrap(); assert_eq!(body["base_revision"],0); assert_eq!(body["trigger"],"offline");
                        if rejected { ("403 Forbidden",json!({"error":"Editing permission required"})) } else {
                            latest["personal_abbreviations"][0]["revision"]=json!(2);
                            latest["personal_abbreviations"][0]["conflicts"]=json!([{"id":operation,"trigger":"offline","base_revision":0}]);
                            ("200 OK",json!({"personal_abbreviations":latest["personal_abbreviations"]}))
                        }
                    } else { ("200 OK",latest.clone()) };
                    let text=response.to_string(); write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",text.len()).unwrap();
                }
            });
            let sync=Sync::new(root.path().into(),directory.clone()).unwrap();
            sync.secret(&Credentials{user:None,server,access_token:"access".into(),refresh_token:String::new(),account:Some("account".into()),device:Some("device".into())}).unwrap();
            sync.cycle().unwrap(); worker.join().unwrap();
            let personal=db.personal(snippet).unwrap(); assert!(db.pending().unwrap().is_empty()); assert_eq!(personal["trigger"],"server");
            assert_eq!(db.records(id).unwrap()[0]["trigger"],"tw");
            if rejected { assert_eq!(personal["rejected"]["trigger"],"offline"); } else {
                assert_eq!(personal["conflicts"][0]["trigger"],"offline");
                db.personal_edit(id,snippet,Some("offline"),2,personal["conflicts"][0]["id"].as_str()).unwrap();
                assert_eq!(db.pending().unwrap()[0].1["body"]["base_revision"],2);
            }
        }
    }
    #[test]
    fn transport_failures_never_discard_queued_operations() {
        assert!(!ServerError::rejected(&anyhow::anyhow!("connection refused at http://127.0.0.1:40901")));
        assert!(!ServerError::rejected(&ServerError { status: 503, message: "Try again".into() }.into()));
        assert!(ServerError::rejected(&ServerError { status: 409, message: "Selection changed".into() }.into()));
        assert!(ServerError::rejected(&ServerError { status: 410, message: "Library is gone".into() }.into()));
    }
    #[test]
    fn failed_cycles_back_off_before_the_pending_fast_path() {
        assert_eq!(Sync::failure_backoff(0), Duration::ZERO);
        assert_eq!(Sync::failure_backoff(1), Duration::from_secs(30));
        assert_eq!(Sync::failure_backoff(2), Duration::from_secs(60));
        assert_eq!(Sync::failure_backoff(3), Duration::from_secs(120));
        assert_eq!(Sync::failure_backoff(4), Duration::from_secs(240));
        assert_eq!(Sync::failure_backoff(5), Duration::from_secs(300));
        assert_eq!(Sync::failure_backoff(40), Duration::from_secs(300));
    }
    #[test]
    fn error_responses_report_the_http_status_when_the_body_is_not_json() {
        let listener=TcpListener::bind("127.0.0.1:0").unwrap(); let address=listener.local_addr().unwrap();
        let worker=std::thread::spawn(move||{
            for index in 0..3 {
                let (mut stream,_)=listener.accept().unwrap(); stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap(); let mut headers=Vec::new(); let mut byte=[0];
                while !headers.ends_with(b"\r\n\r\n") {stream.read_exact(&mut byte).unwrap();headers.push(byte[0]);}
                let (status,mime,body)=match index {0=>("502 Bad Gateway","text/html","<html><body>Proxy login page</body></html>".to_owned()),1=>("426 Upgrade Required","text/html","<html>Upgrade</html>".to_owned()),_=>("409 Conflict","application/json",json!({"error":"Selection changed"}).to_string())};
                write!(stream,"HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
        });
        let fetch=||reqwest::blocking::get(format!("http://{address}")).unwrap();
        let error=Sync::response(fetch()).unwrap_err(); let page=error.downcast_ref::<ServerError>().unwrap();
        assert_eq!(page.status,502); assert_eq!(page.message,"Request failed");
        let error=Sync::response(fetch()).unwrap_err(); let upgrade=error.downcast_ref::<ServerError>().unwrap();
        assert_eq!(upgrade.status,426); assert_eq!(upgrade.message,"Server and client versions must match: rich text requires sync protocol 6");
        let error=Sync::response(fetch()).unwrap_err(); let conflict=error.downcast_ref::<ServerError>().unwrap();
        assert_eq!(conflict.status,409); assert_eq!(conflict.message,"Selection changed");
        worker.join().unwrap();
    }
    #[test]
    fn damaged_cached_asset_is_replaced_by_a_verified_download() {
        for same_size in [false, true] { verify_cache_repair(same_size); }
    }
    fn verify_cache_repair(same_size: bool) {
        let root=tempfile::tempdir().unwrap(); let directory=root.path().join("snippets"); let db=Database::open(&directory).unwrap();
        let id="0123456789abcdef01234567"; let snippet="snippet-0000000001";
        let library=json!({"_id":id,"name":"Mine","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":snippet,"trigger":"one","title":"","content":{"version":1,"type":"plain_text","text":"One"},"revision":1,"state":"active","position":0}]});
        let initial=json!({"protocol":6,"cursor":1,"libraries":[library],"accessible":[id],"assets":[],"conflicts":[]});
        db.apply(&initial,None).unwrap();
        let mut bytes=std::io::Cursor::new(Vec::new()); image::RgbaImage::from_pixel(1,1,image::Rgba([0,0,0,255])).write_to(&mut bytes,image::ImageFormat::Png).unwrap(); let bytes=bytes.into_inner(); let asset=format!("{:x}",Sha256::digest(&bytes));
        let mut fresh=initial.clone(); fresh["cursor"]=json!(2); fresh["assets"]=json!([{"id":asset,"mime_type":"image/png","size":bytes.len(),"width":1,"height":1,"animated":false,"source_urls":[]}]);
        fresh["libraries"][0]["revision"]=json!(2); fresh["libraries"][0]["records"][0]["revision"]=json!(2); fresh["libraries"][0]["records"][0]["content"]=json!({"version":2,"type":"rich_text","markdown":format!("![](typerelay-asset:{asset})"),"assets":[asset]});
        let damaged = if same_size { vec![0; bytes.len()] } else { b"truncated".to_vec() };
        db.put_asset(&json!({"id":asset,"mime_type":"image/png","size":bytes.len(),"width":1,"height":1,"source_urls":[]}), &damaged, true).unwrap();
        let expected=bytes.clone(); let listener=TcpListener::bind("127.0.0.1:0").unwrap(); let server=format!("http://{}",listener.local_addr().unwrap());
        let worker=std::thread::spawn(move||{
            for index in 0..2 {
                let (mut stream,_)=listener.accept().unwrap(); stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap(); let mut headers=Vec::new(); let mut byte=[0];
                while !headers.ends_with(b"\r\n\r\n") {stream.read_exact(&mut byte).unwrap();headers.push(byte[0]);}
                let headers=String::from_utf8(headers).unwrap(); let length=headers.lines().find_map(|line|line.to_lowercase().strip_prefix("content-length: ").and_then(|length|length.parse::<usize>().ok())).unwrap_or(0);stream.read_exact(&mut vec![0;length]).unwrap();
                let (status,mime,body)=match index {1=>{assert!(headers.starts_with("GET /api/v2/assets/"));("200 OK","image/png",bytes.clone())},_=>("200 OK","application/json",fresh.to_string().into_bytes())};
                write!(stream,"HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).unwrap();stream.write_all(&body).unwrap();
            }
        });
        let sync=Sync::new(root.path().into(),directory.clone()).unwrap(); sync.secret(&Credentials{user:None,server,access_token:"access".into(),refresh_token:"".into(),account:None,device:None}).unwrap();
        sync.cycle().unwrap();worker.join().unwrap();let db=Database::open(&directory).unwrap();let (cached,stored)=db.asset(&asset).unwrap().unwrap();
        assert_eq!(stored,expected);assert_eq!(cached["size"],json!(expected.len()));assert!(db.pending().unwrap().is_empty());
    }
    #[test]
    fn full_store_recovers_enrollment_only_with_a_confirmed_receipt() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let db = Database::open(&directory).unwrap();
        let library = |id: &str| json!({"_id":id,"name":id,"state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true},"records":[]});
        let mut libraries = (0..255).map(|i| library(&format!("library-{i}"))).collect::<Vec<_>>();
        db.apply(&json!({"libraries":libraries,"cursor":12}), None).unwrap();
        let file = db.import("Offline", "matches: [{trigger: item, replace: Active}]").unwrap();
        db.enroll("Offline").unwrap();
        let (_, operation) = db.next_pending().unwrap().unwrap();
        let id = "0123456789abcdef01234567";
        let mut remote = library(id);
        remote["name"] = json!("Offline");
        remote["records"] = operation["body"]["snippets"].clone();
        libraries.push(remote.clone());
        let accessible = libraries.iter().map(|row| row["_id"].clone()).collect::<Vec<_>>();
        let full = json!({"protocol":6,"cursor":13,"libraries":libraries,"accessible":accessible});
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let worker = std::thread::spawn(move || {
            let path = format!("GET /api/v2/operations/{} ", operation["body"]["operation_id"].as_str().unwrap());
            for (expected, response) in [
                ("GET /api/v2/sync?cursor=0 ", full.clone()),
                (path.as_str(), json!({"found":false})),
                ("GET /api/v2/sync?cursor=0 ", full),
                (path.as_str(), json!({"found":true,"library_id":id,"library":remote})),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut headers = Vec::new();
                let mut byte = [0];
                while !headers.ends_with(b"\r\n\r\n") { stream.read_exact(&mut byte).unwrap(); headers.push(byte[0]); }
                assert!(headers.starts_with(expected.as_bytes()));
                let body = response.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let sync = Sync::new(root.path().into(), directory).unwrap();
        let mut credentials = Credentials { user:None, server,access_token:"test".into(),refresh_token:String::new(),account:None,device:None };
        assert!(sync.cycle_authenticated(&mut credentials).unwrap_err().is::<crate::database::SnapshotLimit>());
        assert!(db.has_pending().unwrap());
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(12)));
        assert!(db.editor_id(&file.id).is_ok());
        sync.cycle_authenticated(&mut credentials).unwrap();
        worker.join().unwrap();
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.names().unwrap().len(), 256);
        assert_eq!(db.editor_id(id).unwrap().entries[0].replace, "Active");
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(13)));
    }

    #[test]
    fn reconnect_with_failed_image_does_not_consume_detached_edits() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let sync = Sync::new(root.path().into(),directory.clone()).unwrap();
        let db = Database::open(&directory).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}",listener.local_addr().unwrap());
        let mut credentials = Credentials { server:server.clone(), user:Some("alice".into()), account:Some("team".into()), device:None, access_token:"offline".into(), refresh_token:String::new() };
        let response = json!({"protocol":6,"statistics_identity":{"account":"team","user":"alice"},"libraries":[{"_id":"lib","name":"Mine","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000001","state":"active","trigger":"one","revision":1,"content":{"version":1,"type":"plain_text","text":"One"}}]}],"accessible":["lib"]});
        db.apply(&response,None).unwrap();
        db.connection.execute("UPDATE libraries SET synced=0",[]).unwrap();
        db.set_meta("detached",&json!([{"server":server,"account":"team","user":"alice","libraries":["lib"]}])).unwrap();
        let edit = |text:&str| { db.edit(&db.editor("Mine").unwrap(),Some(0),Some(crate::config::Match{trigger:"one".into(),replace:text.into(),..Default::default()})).unwrap(); };
        edit("Two");
        let mut broken = response.clone();
        broken["assets"] = json!([{"id":"a".repeat(64),"size":42}]);
        let worker = std::thread::spawn(move || {
            for (status,body) in [("200 OK",broken.to_string()),("503 Unavailable","{}".into())] {
                let (mut stream,_) = listener.accept().unwrap();
                let mut buffer = [0u8;4096];
                let _ = stream.read(&mut buffer).unwrap();
                write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
        });
        assert!(sync.cycle_authenticated(&mut credentials).is_err());
        worker.join().unwrap();
        assert_eq!(db.detached_accounts().unwrap().len(),1);
        assert!(!db.has_pending().unwrap());
        edit("Three");
        db.apply_pull(&response,&db.meta("statistics_identity").unwrap().unwrap()).unwrap();
        assert_eq!(db.editor("Mine").unwrap().entries[0].replace,"Three");
        assert_eq!(db.pending().unwrap()[0].1["body"]["changes"][0]["value"]["content"]["text"],"Three");
    }

    #[test]
    fn legacy_move_checks_the_receipt_before_adding_a_personal_guard() {
        let root = tempfile::tempdir().unwrap();
        let sync = Sync::new(root.path().into(), root.path().join("snippets")).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let mut credentials = Credentials { server, user:None, account:None, device:None, access_token:"test".into(), refresh_token:String::new() };
        let worker = std::thread::spawn(move || {
            for (path, response) in [
                ("GET /api/v2/operations/delivered ", json!({"found":true,"moved":["original"]})),
                ("GET /api/v2/operations/pending ", json!({"found":false})),
                ("POST /api/v2/snippets/batch ", json!({"moved":["pending"]})),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut headers = Vec::new();
                let mut byte = [0];
                while !headers.ends_with(b"\r\n\r\n") { stream.read_exact(&mut byte).unwrap(); headers.push(byte[0]); }
                let headers = String::from_utf8(headers).unwrap();
                assert!(headers.starts_with(path));
                if path.starts_with("POST") {
                    let length = headers.to_lowercase().lines().find_map(|line| line.strip_prefix("content-length: ").and_then(|n| n.parse().ok())).unwrap();
                    let mut body = vec![0; length];
                    stream.read_exact(&mut body).unwrap();
                    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"operation_id":"pending","destination_audience":"personal"}));
                }
                let body = response.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let mut send = |id| sync.send_reviewed(&mut credentials, "snippets/batch", &json!({"operation_id":id})).unwrap()["moved"].clone();
        assert_eq!(send("delivered"), json!(["original"]));
        assert_eq!(send("pending"), json!(["pending"]));
        worker.join().unwrap();
    }
    #[test]
    fn merged_markdown_uploads_new_images_before_resolving_and_retries_after_failure() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let sync = Sync::new(root.path().into(),directory.clone()).unwrap();
        let db = Database::open(&directory).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}",listener.local_addr().unwrap());
        sync.secret(&Credentials { server,user:None,account:None,device:None,access_token:"access".into(),refresh_token:String::new() }).unwrap();
        let library = json!({"_id":"source","name":"Source","revision":7,"state":"active","permissions":{"read":true,"edit":true},"records":[]});
        db.apply(&json!({"protocol":6,"libraries":[library],"conflicts":[{"_id":"conflict","library":"source","snippet":"one"}]}),None).unwrap();
        let bytes = b"image bytes";
        let asset = format!("{:x}", Sha256::digest(bytes));
        let merged = json!({"content":{"version":2,"type":"rich_text","markdown":format!("![](typerelay-asset:{asset})"),"assets":["stale"]}});
        db.put_asset(&json!({"id":asset,"mime_type":"image/png","source_urls":[]}), bytes, false).unwrap();
        let worker = std::thread::spawn(move || {
            for step in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let (headers, body) = read_request(&stream).unwrap();
                let response = match step {
                    0 | 2 => {
                        assert!(headers.starts_with("POST /api/v2/assets/presence "));
                        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["ids"], json!([asset]));
                        json!({"missing":[asset]})
                    }
                    1 | 3 => {
                        assert!(headers.starts_with(&format!("PUT /api/v2/assets/{asset} ")));
                        assert_eq!(body, bytes);
                        json!({})
                    }
                    4 => {
                        assert!(headers.starts_with("POST /api/v2/conflicts/conflict "));
                        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["value"]["content"]["assets"], json!([asset]));
                        json!({"resolved":"conflict"})
                    }
                    _ => {
                        assert!(headers.starts_with("GET /api/v2/sync?cursor=0 "));
                        json!({"protocol":6,"libraries":[library],"conflicts":[]})
                    }
                }.to_string();
                let status = if step == 1 { "503 Unavailable" } else { "200 OK" };
                write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            }
        });
        let resolve = || sync.resolve_conflict_as(None,"conflict","source",7,"merged",Some(merged.clone()));
        assert_eq!(resolve().unwrap_err().downcast_ref::<ServerError>().unwrap().status, 503);
        assert_eq!(db.review_conflicts().unwrap().len(),1);
        assert!(resolve().unwrap().is_none());
        worker.join().unwrap();
        assert!(db.review_conflicts().unwrap().is_empty());
    }

    #[test]
    fn stale_conflict_revision_or_library_stops_before_sending() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let sync = Sync::new(root.path().into(),directory.clone()).unwrap();
        let db = Database::open(&directory).unwrap();
        sync.secret(&Credentials { server:"http://127.0.0.1:9".into(),user:Some("alice".into()),account:Some("team".into()),device:None,access_token:"offline".into(),refresh_token:String::new() }).unwrap();
        db.apply(&json!({"protocol":6,"libraries":[{"_id":"new","name":"Current","revision":7,"state":"active","permissions":{"read":true,"edit":true},"records":[]}],"conflicts":[{"_id":"conflict","library":"new","snippet":"one"}]}),None).unwrap();
        for (library,revision) in [("new",6),("old",7)] {
            assert!(sync.resolve_conflict_as(None,"conflict",library,revision,"local",None).unwrap_err().to_string().contains("Library changed"));
        }
        assert_eq!(db.review_conflicts().unwrap().len(),1);
    }

    #[test]
    fn failed_download_allows_independent_writes_and_usage_then_retries_in_order() {
        for missing in [false, true] { verify_partial_sync(missing); }
    }
    fn verify_partial_sync(missing: bool) {
        use crate::config::Match;
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let sync = Sync::new(root.path().into(),directory.clone()).unwrap();
        let db = Database::open(&directory).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let identity = json!({"server":server,"account":"team","user":"alice"});
        let mut credentials = Credentials { server, account:Some("team".into()), user:Some("alice".into()), device:None, access_token:"test".into(), refresh_token:String::new() };
        let event = Database::usage_event("text","text",false,"copy","mobile",5);
        let library = |id:&str| json!({"_id":id,"name":id,"state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":id,"state":"active","revision":1,"content":{"version":1,"type":"plain_text","text":id}}]});
        let mut pull = json!({"protocol":6,"cursor":3,"statistics_identity":identity,"accessible":["image","text","restricted"],"libraries":[library("image"),library("text"),library("restricted")]});
        db.apply(&pull,None).unwrap();
        db.queue_usage(&identity,&event).unwrap();
        let bytes = b"verified image";
        let asset = format!("{:x}",Sha256::digest(bytes));
        let metadata = json!({"id":asset,"size":bytes.len(),"mime_type":"image/png","source_urls":[]});
        db.put_asset(&metadata,bytes,false).unwrap();
        let image = db.edit(&db.editor_id("image").unwrap(),Some(0),Some(Match { kind:"rich_text".into(), replace:format!("![](typerelay-asset:{asset})"), ..Default::default() })).unwrap();
        db.edit(&image,None,Some(Match { replace:"Next".into(), ..Default::default() })).unwrap();
        let expected = db.pending().unwrap();
        for id in ["restricted","text"] {
            db.edit(&db.editor_id(id).unwrap(),Some(0),Some(Match { replace:"Saved".into(), ..Default::default() })).unwrap();
        }
        // If the projection cannot be rebuilt, the accepted text write must replay with its original ID.
        let expected = if missing { db.pending().unwrap() } else { expected };
        db.connection.execute(if missing { "DELETE FROM assets" } else { "UPDATE assets SET data=X'00'" },[]).unwrap();
        pull["cursor"] = json!(4);
        pull["libraries"][2]["permissions"]["edit"] = json!(false);
        pull["assets"] = json!([metadata]);
        let worker = std::thread::spawn(move || {
            let mut saved = None;
            for step in (0..9).chain(missing.then_some(2)).chain([9]) {
                let (mut stream,_) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let (headers,body) = read_request(&stream).unwrap();
                let (path, reply) = match step {
                    0 | 4 | 9 => ("GET /api/v2/sync?",pull.to_string().into_bytes()),
                    1 => ("GET /api/v2/assets/",b"{}".to_vec()),
                    2 => {
                        if let Some(first) = saved.replace(body.clone()) { assert_eq!(body, first); }
                        pull["libraries"][1]["records"][0]["content"]["text"] = json!("Saved");
                        ("POST /api/v2/libraries/text/snippets ",json!({"library":pull["libraries"][1],"cursor":999}).to_string().into_bytes())
                    }
                    3 => {
                        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["events"][0],event);
                        ("POST /api/v2/statistics/events ",json!({"accepted":[event["event_id"]]}).to_string().into_bytes())
                    }
                    5 => ("GET /api/v2/assets/",bytes.to_vec()),
                    6 => ("POST /api/v2/assets/presence ",br#"{"missing":[]}"#.to_vec()),
                    7 | 8 => {
                        let request: Value = serde_json::from_slice(&body).unwrap();
                        assert_eq!(request["base_revision"],step-6);
                        let change = &request["changes"][0];
                        let mut record = change["value"].clone();
                        record["id"] = change["id"].clone();
                        record["state"] = json!("active");
                        record["revision"] = json!(if step == 7 { 2 } else { 1 });
                        if step == 7 { pull["libraries"][0]["records"][0] = record; }
                        else { pull["libraries"][0]["records"].as_array_mut().unwrap().push(record); }
                        pull["libraries"][0]["revision"] = json!(step-5);
                        ("POST /api/v2/libraries/image/snippets ",json!({"library":pull["libraries"][0]}).to_string().into_bytes())
                    }
                    _ => unreachable!(),
                };
                assert!(headers.starts_with(path), "step {step}: {headers}");
                let status = if step == 1 { "503 Unavailable" } else { "200 OK" };
                write!(stream,"HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",reply.len()).unwrap();
                stream.write_all(&reply).unwrap();
            }
        });
        let error = sync.cycle_authenticated(&mut credentials).unwrap_err();
        assert_eq!(error.downcast_ref::<ServerError>().map(|error|error.status),Some(503),"{error:#}");
        assert_eq!(db.meta("cursor").unwrap(),Some(json!(3)));
        assert_eq!(db.library("restricted").unwrap()["permissions"]["edit"],false);
        assert_eq!(db.pending().unwrap(),expected);
        assert!(db.pending_usage(&identity).unwrap().is_empty());
        assert_eq!(db.editor_id("text").unwrap().entries[0].replace,"Saved");
        sync.cycle_authenticated(&mut credentials).unwrap();
        worker.join().unwrap();
        assert_eq!(db.meta("cursor").unwrap(),Some(json!(4)));
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.asset(&asset).unwrap().unwrap().1,bytes);
    }

    #[test]
    fn failed_asset_download_applies_only_server_restrictions() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let sync = Sync::new(root.path().into(), directory.clone()).unwrap();
        let db = Database::open(&directory).unwrap();
        let credentials = Credentials { user:None, server:"http://127.0.0.1:9".into(), access_token:"offline".into(), refresh_token:String::new(), account:None, device:None };
        let library = |id: &str| json!({"_id":id,"name":id,"state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":id,"state":"active","revision":1,"content":{"version":1,"type":"plain_text","text":id}}]});
        db.apply(&json!({"libraries":[library("lost"),library("purged"),library("retained")],"cursor":1}), None).unwrap();
        let mut response = json!({"protocol":6,"cursor":2,"accessible":["retained"],"purged":["purged"],"libraries":[library("retained")],"assets":[{"id":"a".repeat(64),"size":42}]});
        response["libraries"][0]["permissions"]["edit"] = json!(false);
        response["libraries"][0]["records"] = json!([]);
        assert!(sync.download_assets(&credentials, &db, &response).is_err());
        assert_eq!(db.library("lost").unwrap()["state"], "revoked");
        assert!(db.records("lost").unwrap().is_empty());
        assert_eq!(db.library("purged").unwrap()["state"], "purged");
        assert_eq!(db.library("retained").unwrap()["permissions"]["edit"], false);
        assert_eq!(db.records("retained").unwrap().len(), 1);
        assert_eq!(db.meta("cursor").unwrap(), Some(json!(1)));
    }

    #[test]
    fn disconnect_returns_pending_purges_to_trash_and_scrubs_expired_items() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let sync = Sync::new(root.path().into(), directory.clone()).unwrap();
        let db = Database::open(&directory).unwrap();
        let expires = (chrono::Utc::now() + chrono::Duration::days(4)).to_rfc3339();
        let library = |id: &str| json!({"_id":id,"name":id,"revision":1,"state":"trashed","permissions":{"read":true,"edit":true,"manage":true},"expires_at":expires,"records":[]});
        let mut active = library("active");
        active["state"] = json!("active");
        active["records"] = json!(["one","expired"].map(|id| json!({"id":id,"revision":1,"state":"trashed","expires_at":expires,"content":{"version":1,"type":"plain_text","text":"Private"}})));
        db.apply(&json!({"libraries":[active,library("group")]}), None).unwrap();
        db.empty(&db.trash().unwrap()).unwrap();
        assert_eq!(db.pending_count().unwrap(), 3);
        db.connection.execute("UPDATE snippets SET data=json_set(data,'$.expires_at','2020-01-01T00:00:00Z') WHERE id='expired'", []).unwrap();
        sync.disconnect().unwrap();
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.trash().unwrap().len(), 2);
        assert_eq!(db.library("group").unwrap()["expires_at"], expires);
        assert_eq!(db.record("active", "one").unwrap().unwrap()["expires_at"], expires);
        let expired = db.record("active", "expired").unwrap().unwrap();
        assert_eq!(expired["state"], "purged");
        assert!(expired.get("content").is_none());
    }
    #[test]
    fn disconnect_keeps_stale_pending_changes_out_of_the_next_upload() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let sync = Sync::new(root.path().into(),directory.clone()).unwrap();
        let db = Database::open(&directory).unwrap();
        let server = "http://127.0.0.1:9";
        sync.secret(&Credentials { user:Some("alice".into()), server:server.into(), access_token:"offline".into(), refresh_token:String::new(), account:Some("team".into()), device:None }).unwrap();
        let identity = json!({"server":server,"account":"team","user":"alice"});
        let mut response = json!({"protocol":6,"accessible":["source"],"libraries":[{"_id":"source","name":"Source","state":"active","revision":1,"permissions":{"read":true,"edit":true},"records":[{"id":"one","trigger":"one","state":"active","revision":1,"content":{"version":1,"type":"plain_text","text":"One"}}]}]});
        db.apply_pull(&response,&identity).unwrap();
        db.edit(&db.editor("Source").unwrap(),Some(0),Some(crate::config::Match { trigger:"one".into(), replace:"Offline".into(), ..Default::default() })).unwrap();
        response["libraries"][0]["revision"] = json!(2);
        response["libraries"][0]["records"][0]["revision"] = json!(2);
        response["libraries"][0]["records"][0]["content"]["text"] = json!("Peer");
        db.apply_pull(&response,&identity).unwrap();
        assert_eq!(db.editor("Source").unwrap().entries[0].replace,"Offline");
        sync.disconnect().unwrap();
        db.apply_pull(&response,&identity).unwrap();
        assert!(!db.has_pending().unwrap());
        assert_eq!(db.editor("Source").unwrap().entries[0].replace,"Peer");
        assert_eq!(db.recovery().unwrap()[0]["data"]["value"]["content"]["text"],"Offline");
    }

    #[test]
    fn disconnecting_a_second_account_preserves_the_first_accounts_offline_edits() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("snippets");
        let sync = Sync::new(root.path().into(), directory.clone()).unwrap();
        let db = Database::open(&directory).unwrap();
        let server = "http://127.0.0.1:9";
        let response = |id: &str| json!({"protocol":6,"accessible":[id],"libraries":[{"_id":id,"name":id,"state":"active","revision":1,"permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":format!("snippet-{id}"),"trigger":id,"state":"active","revision":1,"content":{"version":1,"type":"plain_text","text":"Server"}}]}]});
        for id in ["first","second"] {
            sync.secret(&Credentials { user:Some("alice".into()), server:server.into(), access_token:"offline".into(), refresh_token:String::new(), account:Some(id.into()), device:None }).unwrap();
            db.apply_pull(&response(id), &json!({"server":server,"account":id,"user":"alice"})).unwrap();
            sync.disconnect().unwrap();
            db.edit(&db.editor(id).unwrap(), Some(0), Some(crate::config::Match { trigger:id.into(), replace:"Offline".into(), ..Default::default() })).unwrap();
        }
        db.apply_pull(&response("first"), &json!({"server":server,"account":"first","user":"alice"})).unwrap();
        assert_eq!(db.editor("first").unwrap().entries[0].replace, "Offline");
        assert_eq!(db.pending().unwrap().len(), 1);
        assert_eq!(db.detached_accounts().unwrap()[0]["account"], "second");
        assert!(db.meta("last_reconnect_backup").unwrap().is_some());
    }

    #[test]
    fn disconnect_succeeds_when_server_is_unavailable() {
        let root = tempfile::tempdir().unwrap(); let directory = root.path().join("snippets");
        let sync = Sync::new(root.path().into(), directory.clone()).unwrap();
        sync.secret(&Credentials { user:None, server: "http://127.0.0.1:9".into(), access_token: "offline".into(), refresh_token: "offline".into(), account:Some("account-one".into()), device:Some("device-one".into()) }).unwrap();
		let db=Database::open(&directory).unwrap();let id="0123456789abcdef01234567";db.apply(&json!({"libraries":[{"_id":id,"name":"Mine","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[{"id":"snippet-0000000001","trigger":"one","title":"","content":{"version":1,"type":"plain_text","text":"One"},"revision":1,"state":"active","position":0}]}],"accessible":[id]}),None).unwrap();db.set_meta("cursor", &json!(42)).unwrap();
        let identity=json!({"server":"http://127.0.0.1:9","account":"account-one","user":"user"});db.queue_usage(&identity,&Database::usage_event(id,"snippet-0000000001",false,"copy","terminal",3)).unwrap();
        sync.disconnect().unwrap();
        assert!(db.pending_usage(&identity).unwrap().is_empty());
        assert!(!root.path().join("sync/credentials.json").exists());
		let db=Database::open(&directory).unwrap();assert_eq!(db.meta("cursor").unwrap(), Some(json!(0)));assert_eq!(db.connection.query_row("SELECT count(*) FROM base_snippets",[],|row|row.get::<_,i64>(0)).unwrap(),1);assert_eq!(db.meta("detached").unwrap().unwrap()[0]["account"],"account-one");
        sync.disconnect().unwrap();
		assert_eq!(Database::open(&directory).unwrap().meta("detached").unwrap().unwrap()[0]["account"],"account-one");
    }
	#[test]
	fn disconnect_cancels_pending_local_merge_without_removing_source() {
		let root=tempfile::tempdir().unwrap();let directory=root.path().join("snippets");let sync=Sync::new(root.path().into(),directory.clone()).unwrap();sync.secret(&Credentials{user:None,server:"http://127.0.0.1:9".into(),access_token:"offline".into(),refresh_token:"offline".into(),account:Some("account".into()),device:Some("device".into())}).unwrap();let db=Database::open(&directory).unwrap();let destination="0123456789abcdef01234567";db.apply(&json!({"libraries":[{"_id":destination,"name":"Destination","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[]}],"accessible":[destination]}),None).unwrap();let source=db.import("Recovered","matches: [{trigger: recovered, replace: Recovered}]").unwrap();assert!(db.merge(&source.id,destination).unwrap());assert!(db.pending_merge(&source.id).unwrap());sync.disconnect().unwrap();let db=Database::open(&directory).unwrap();assert_eq!(db.library(&source.id).unwrap()["state"],"active");assert_eq!(db.records(&source.id).unwrap().len(),1);assert!(!db.pending_merge(&source.id).unwrap());assert_eq!(db.connection.query_row("SELECT count(*) FROM recovery",[],|row|row.get::<_,i64>(0)).unwrap(),0);
	}
    #[test]
    fn idle_browser_connection_does_not_cancel_callback_listener() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let _client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut stream, _) = listener.accept().unwrap();
        assert_eq!(Sync::callback(&mut stream, "expected", Duration::from_millis(10)).unwrap(), None);
    }
    #[test]
    fn registered_app_callback_is_validated_before_delivery() {
        let root=tempfile::tempdir().unwrap();
        assert!(!Sync::receive_callback(root.path(),"https://example.test/callback?code=x").unwrap());
        assert!(Sync::receive_callback(root.path(),"typerelay://oauth/callback?code=x&state=y").unwrap());
        assert_eq!(fs::read_to_string(root.path().join("sync/oauth-callback")).unwrap(),"typerelay://oauth/callback?code=x&state=y");
    }
	#[test]
	fn desktop_authentication_can_cancel_and_ignores_a_late_callback() {
		let root=tempfile::tempdir().unwrap();let path=root.path().to_path_buf();let sync=Sync::new(path.clone(),path.join("snippets")).unwrap();let cancelled=std::sync::Arc::new(AtomicBool::new(false));let signal=cancelled.clone();let worker=std::thread::spawn(move||sync.connect_cancellable("http://127.0.0.1:3040",false,true,&signal));std::thread::sleep(Duration::from_millis(50));Sync::receive_callback(&path,"typerelay://oauth/callback?code=late&state=old-state").unwrap();std::thread::sleep(Duration::from_millis(50));cancelled.store(true,Ordering::SeqCst);assert_eq!(worker.join().unwrap().unwrap_err().to_string(),"Authentication cancelled");assert!(!path.join("sync/credentials.json").exists());
	}
    #[test]
    fn synced_library_merge_moves_then_trashes_with_stable_operations() {
        for concurrent_addition in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let directory = root.path().join("snippets");
            let db = Database::open(&directory).unwrap();
            let source = "0123456789abcdef01234567";
            let destination = "1123456789abcdef01234567";
            let source_record = json!({"id":"snippet-source-000000","trigger":"source","title":"","content":{"version":1,"type":"plain_text","text":"Source"},"revision":1,"state":"active","position":0});
            let destination_record = json!({"id":"snippet-destination-0","trigger":"destination","title":"","content":{"version":1,"type":"plain_text","text":"Destination"},"revision":1,"state":"active","position":0});
            let active_source = json!({"_id":source,"name":"Source","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[source_record]});
            let active_destination = json!({"_id":destination,"name":"Destination","revision":1,"state":"active","permissions":{"read":true,"edit":true,"manage":true},"records":[destination_record]});
            db.apply(&json!({"protocol":6,"cursor":1,"libraries":[active_source,active_destination],"accessible":[source,destination],"assets":[],"conflicts":[]}), None).unwrap();
            assert!(db.merge(source, destination).unwrap());
            let operation = db.pending().unwrap()[0].1.clone();
            let move_id = operation["move_body"]["operation_id"].clone();
            let trash_id = operation["trash_operation_id"].clone();
            let mut moved_source = active_source.clone();
            moved_source["revision"] = json!(2);
            moved_source["records"] = json!([]);
            if concurrent_addition {
                let mut extra = source_record.clone();
                extra["id"] = json!("snippet-arrived-later");
                extra["trigger"] = json!("added");
                moved_source["records"] = json!([extra]);
            }
            let mut moved_destination = active_destination.clone();
            moved_destination["revision"] = json!(2);
            let mut records = moved_destination["records"].as_array().unwrap().clone();
            let mut moved = source_record.clone();
            moved["library"] = json!(destination);
            moved["revision"] = json!(2);
            moved["position"] = json!(1);
            records.push(moved);
            moved_destination["records"] = json!(records);
            let mut trashed_source = moved_source.clone();
            trashed_source["revision"] = json!(3);
            trashed_source["state"] = json!("trashed");
            trashed_source["expires_at"] = json!((chrono::Utc::now() + chrono::Duration::days(30)).to_rfc3339());
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let server = format!("http://{}", listener.local_addr().unwrap());
            let worker = std::thread::spawn(move || {
                let mut paths = Vec::new();
                for request_index in 0..(if concurrent_addition { 3 } else { 4 }) {
                    let (mut stream, _) = listener.accept().unwrap();
                    let mut bytes = Vec::new();
                    let mut byte = [0];
                    while !bytes.ends_with(b"\r\n\r\n") {
                        stream.read_exact(&mut byte).unwrap();
                        bytes.push(byte[0]);
                    }
                    let headers = String::from_utf8(bytes).unwrap();
                    let first = headers.lines().next().unwrap().to_owned();
                    let length = headers.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length: ").and_then(|value| value.parse::<usize>().ok())).unwrap_or(0);
                    let mut body = vec![0; length];
                    stream.read_exact(&mut body).unwrap();
                    paths.push(first.clone());
                    let response = if first.starts_with("POST /api/v2/snippets/batch ") {
                        let body: Value = serde_json::from_slice(&body).unwrap();
                        assert_eq!(body["operation_id"], move_id);
                        assert_eq!(body["destination_audience"], "personal");
                        json!({"libraries":[moved_source,moved_destination],"moved":["snippet-source-000000"]})
                    } else if first.starts_with("POST /api/v2/trash/action ") {
                        let body: Value = serde_json::from_slice(&body).unwrap();
                        assert_eq!(body["operation_id"], trash_id);
                        assert_eq!(body["target"]["revision"], 2);
                        json!({"library":trashed_source})
                    } else if request_index == 0 {
                        json!({"protocol":6,"cursor":1,"libraries":[active_source,active_destination],"accessible":[source,destination],"assets":[],"conflicts":[]})
                    } else {
                        let final_source = if concurrent_addition { &moved_source } else { &trashed_source };
                        json!({"protocol":6,"cursor":2,"libraries":[final_source,moved_destination],"accessible":[source,destination],"assets":[],"conflicts":[]})
                    };
                    let text = response.to_string();
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", text.len(), text).unwrap();
                }
                paths
            });
            let sync = Sync::new(root.path().into(), directory.clone()).unwrap();
            sync.secret(&Credentials { user:None, server, access_token: "access".into(), refresh_token: "refresh".into(), account: Some("account".into()), device: Some("device".into()) }).unwrap();
            sync.cycle().unwrap();
            let paths = worker.join().unwrap();
            assert!(paths[1].contains("snippets/batch"));
            assert_eq!(paths[2].contains("trash/action"), !concurrent_addition);
            let db = Database::open(&directory).unwrap();
            assert!(db.pending().unwrap().is_empty());
            assert_eq!(db.library(source).unwrap()["state"], if concurrent_addition { "active" } else { "trashed" });
            if concurrent_addition {
                assert_eq!(db.records(source).unwrap()[0]["id"], "snippet-arrived-later");
                assert!(db.meta("last_failure").unwrap().unwrap().as_str().unwrap().contains("was kept"));
            }
            assert_eq!(db.records(destination).unwrap().iter().filter(|record| record["state"] == "active").count(), 2);
        }
    }
    #[cfg(target_os="linux")]
    #[test]
    fn only_ssl_trusted_nss_certificates_are_loaded() {
        let list="Certificate Nickname  Trust Attributes\n\nDBH Caddy Local Authority  C,,\nEmail only  ,C,\nUntrusted  ,,,\n";
        assert_eq!(Sync::trusted_nss_nicknames(list),vec!["DBH Caddy Local Authority"]);
    }
}

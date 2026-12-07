use super::AiState;
use crate::{
    credentials::FileCredentials,
    jobs::LibraryJobs,
    settings::{self, SettingsState},
};
use serde::{Deserialize, Serialize};
use sticker_core::ai::client::{Format, Probe, endpoint};
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    pub enabled: bool,
    pub address: String,
    pub model: String,
    pub format: Format,
    pub fill_names: bool,
    pub auto_import: bool,
    pub pause_on_metered: bool,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            enabled: false,
            address: String::new(),
            model: String::new(),
            format: Format::Auto,
            fill_names: false,
            auto_import: true,
            pause_on_metered: true,
        }
    }
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AiSettings {
    #[serde(flatten)]
    pub options: Options,
    pub probe: Probe,
}

impl AiSettings {
    fn configure(&mut self, options: Options) {
        if self.options.address != options.address
            || self.options.model != options.model
            || self.options.format != options.format
        {
            self.probe = Probe::default();
        }
        self.options = options;
    }
}

#[derive(Default)]
pub struct KeyCache(Option<(String, Result<String, String>)>);
fn account(address: &str) -> Result<String, String> {
    let (base, _) = endpoint(address).map_err(|e| e.message())?;
    let url = url::Url::parse(&base).map_err(|_| "接口地址无效")?;
    Ok(format!("ai:{}", url.origin().ascii_serialization()))
}
impl KeyCache {
    pub fn read(&mut self, app: &AppHandle, address: &str) -> Result<String, String> {
        let id = account(address)?;
        if let Some((prior, value)) = &self.0
            && *prior == id
        {
            return value.clone();
        }
        let value = FileCredentials::of(app).ai_key(&id);
        self.0 = Some((id, value.clone()));
        value
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    #[serde(flatten)]
    config: AiSettings,
    has_key: bool,
}
#[tauri::command]
pub async fn ai_settings(app: AppHandle) -> Result<View, String> {
    view(&app)
}
fn view(app: &AppHandle) -> Result<View, String> {
    let state = app.state::<AiState>();
    let mut cache = state.key.lock().unwrap();
    let config = app.state::<SettingsState>().get().ai;
    let has_key = if config.options.address.is_empty() {
        false
    } else {
        !cache.read(app, &config.options.address)?.is_empty()
    };
    Ok(View { config, has_key })
}
#[tauri::command]
pub async fn set_ai_settings(
    app: AppHandle,
    mut options: Options,
    key: Option<String>,
) -> Result<View, String> {
    options.address = options.address.trim().trim_end_matches('/').into();
    options.model = options.model.trim().into();
    if !options.address.is_empty() {
        account(&options.address)?;
    }
    let state = app.state::<AiState>();
    let mut cache = state.key.lock().unwrap();
    app.state::<LibraryJobs>()
        .stationary(|| -> Result<(), String> {
            let old = app.state::<SettingsState>().get().ai.options;
            let reset = key.is_some()
                || options.enabled != old.enabled
                || options.address != old.address
                || options.model != old.model
                || options.format != old.format
                || options.fill_names != old.fill_names;
            if let Some(key) = key {
                let id = account(&options.address)?;
                FileCredentials::of(&app).save_ai_key(&id, key.trim())?;
                cache.0 = Some((id, Ok(key.trim().into())));
            }
            settings::update(&app, |s| s.ai.configure(options))?;
            if reset {
                state
                    .generation
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            Ok(())
        })
        .ok_or("正在移动仓库，请稍后保存")??;
    drop(cache);
    view(&app)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::{CredentialStore, FileCredentials};
    use sticker_core::sync::network::Credentials;

    #[test]
    fn probe_persists_only_for_the_same_endpoint_model_and_format() {
        let dir = tempfile::tempdir().unwrap();
        let mut settings = crate::settings::Settings::default();
        let options = Options {
            address: "http://localhost/v1".into(),
            model: "mock".into(),
            ..Options::default()
        };
        settings.ai.configure(options.clone());
        let probe = Probe {
            format: Some(Format::ChatCompletions),
            omit_store: true,
        };
        settings.ai.probe = probe.clone();
        settings.save(dir.path()).unwrap();
        let mut saved = crate::settings::Settings::load(dir.path()).ai;
        saved.configure(Options {
            auto_import: true,
            ..options.clone()
        });
        assert_eq!(saved.probe, probe);
        for changed in [
            Options {
                address: "http://localhost/v2".into(),
                ..options.clone()
            },
            Options {
                model: "another".into(),
                ..options.clone()
            },
            Options {
                format: Format::Responses,
                ..options.clone()
            },
        ] {
            let mut cfg = saved.clone();
            cfg.configure(changed);
            assert_eq!(cfg.probe, Probe::default());
        }
    }
    #[test]
    fn credentials_share_the_private_store_but_not_origins_or_ipc() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileCredentials::new(dir.path());
        let account_a = account("https://first.invalid/v1/responses").unwrap();
        assert_eq!(
            account_a,
            account("https://first.invalid/v1/chat/completions").unwrap()
        );
        let account_b = account("https://second.invalid/v1").unwrap();
        store.save("sync-account", &Credentials::default()).unwrap();
        store.save_ai_key(&account_a, "local-test-value").unwrap();
        assert_eq!(store.ai_key(&account_a).unwrap(), "local-test-value");
        assert!(store.ai_key(&account_b).unwrap().is_empty());
        let public = serde_json::to_value(View {
            config: AiSettings::default(),
            has_key: true,
        })
        .unwrap();
        assert_eq!(public["hasKey"], true);
        assert_eq!(public["enabled"], false);
        assert_eq!(public["fillNames"], false);
        assert_eq!(public["autoImport"], true);
        assert_eq!(public["pauseOnMetered"], true);
        assert!(public.get("key").is_none());
        store.save_ai_key(&account_a, "").unwrap();
        assert!(store.ai_key(&account_a).unwrap().is_empty());
        assert!(store.read("sync-account").is_ok());
    }
}

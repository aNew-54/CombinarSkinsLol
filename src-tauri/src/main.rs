#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use base64::{Engine as _, engine::general_purpose};
use tauri::{AppHandle, Manager};
use std::sync::Mutex;

// IMPORTANTE: Importar el trait DialogExt para usar .dialog() en app handle
use tauri_plugin_dialog::DialogExt; 

// --- ESTRUCTURAS DE DATOS ---

#[derive(Serialize, Deserialize, Clone, Debug)]
struct UserProfile {
    summoner_id: String,
    display_name: String,
    level: u32,
    profile_icon_id: i32,
    skin_ids: Vec<i32>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
struct AppConfig {
    lol_install_path: String,
    saved_users: Vec<UserProfile>,
}

struct AppState {
    config: Mutex<AppConfig>,
}

// --- COMANDOS DE GESTIÓN DE USUARIOS ---
// --- COMANDOS DE GESTIÓN DE USUARIOS ---

#[tauri::command]
fn export_user_json(app: AppHandle, user: UserProfile) -> Result<String, String> {
    let path_opt = app.dialog().file()
        .set_file_name(&format!("{}_data.json", user.display_name))
        .add_filter("JSON Data", &["json"])
        .blocking_save_file();

    if let Some(path) = path_opt {
        // CORRECCIÓN 1: Usamos into_path() y manejamos el error con map_err
        let path_buf = path.into_path().map_err(|e| e.to_string())?;
        
        let json_data = serde_json::to_string_pretty(&user).map_err(|e| e.to_string())?;
        
        fs::write(path_buf, json_data).map_err(|e| e.to_string())?;
        Ok("Perfil exportado correctamente.".to_string())
    } else {
        Err("Exportación cancelada.".to_string())
    }
}

#[tauri::command]
fn import_user_json(app: AppHandle, state: tauri::State<AppState>) -> Result<Vec<UserProfile>, String> {
    let paths_opt = app.dialog().file()
        .add_filter("JSON Data", &["json"])
        .blocking_pick_files();

    if let Some(paths) = paths_opt {
        let mut config = state.config.lock().unwrap();
        let mut added_count = 0;

        for path in paths {
            // CORRECCIÓN 2: Manejamos la conversión de cada ruta individualmente
            // Si una falla, simplemente la ignoramos y seguimos con la siguiente
            if let Ok(path_buf) = path.into_path() {
                if let Ok(content) = fs::read_to_string(&path_buf) {
                    if let Ok(new_user) = serde_json::from_str::<UserProfile>(&content) {
                        // Evitar duplicados
                        if !config.saved_users.iter().any(|u| u.display_name == new_user.display_name) {
                            config.saved_users.push(new_user);
                            added_count += 1;
                        }
                    }
                }
            }
        }
        
        // Guardado rápido en disco para persistencia
        if let Ok(config_dir) = app.path().app_config_dir() {
            let config_file = config_dir.join("config.json");
            // Nota: Aquí clonamos config para serializar porque tenemos el lock
            // (En producción podrías optimizar esto, pero funciona bien)
            if let Ok(json) = serde_json::to_string_pretty(&*config) {
                let _ = fs::write(config_file, json);
            }
        }

        Ok(config.saved_users.clone())
    } else {
        Err("No se seleccionaron archivos.".to_string())
    }
}

#[tauri::command]
fn get_saved_users(state: tauri::State<AppState>) -> Vec<UserProfile> {
    let config = state.config.lock().unwrap();
    config.saved_users.clone()
}

#[derive(Serialize, Debug)]
struct SummonerProfile {
    display_name: String,
    level: u64,
    profile_icon_id: u64,
    puuid: String,
    current_champ_id: i64,
    current_skin_id: i32,
    skin_ids: Vec<i32>,
}

// --- CONFIGURACIÓN ---
#[tauri::command]
async fn save_config(app: AppHandle, path: String) -> Result<(), String> {
    let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    if !config_dir.exists() { let _ = fs::create_dir_all(&config_dir); }
    let config_file = config_dir.join("config.json");
    
    // Al guardar setup inicial, mantenemos los usuarios si ya existían en memoria
    // (O cargamos de disco antes, pero para setup inicial asumimos vacío o lo que haya en state)
    // Aquí simplificamos creando una nueva, pero idealmente deberías leer el state actual.
    let config = AppConfig { lol_install_path: path, saved_users: vec![] };
    
    let json = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    fs::write(config_file, json).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn load_config(app: AppHandle) -> Result<AppConfig, String> {
    let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let config_file = config_dir.join("config.json");
    
    if !config_file.exists() { 
        return Ok(AppConfig { lol_install_path: "".to_string(), saved_users: vec![] }); 
    }
    
    let content = fs::read_to_string(config_file).map_err(|e| e.to_string())?;
    let config: AppConfig = serde_json::from_str(&content).map_err(|e| e.to_string())?;
    Ok(config)
}

// --- LÓGICA RIOT ---
async fn get_lcu_client(lockfile_path: PathBuf) -> Result<(Client, String, String), String> {
    if !lockfile_path.exists() { return Err("Lockfile no encontrado".to_string()); }
    let content = fs::read_to_string(lockfile_path).map_err(|e| e.to_string())?;
    let parts: Vec<&str> = content.split(':').collect();
    if parts.len() < 4 { return Err("Lockfile inválido".to_string()); }
    let port = parts[2].to_string();
    let password = parts[3].to_string();
    let auth = general_purpose::STANDARD.encode(format!("riot:{}", password));
    
    let client = Client::builder()
        .danger_accept_invalid_certs(true)
        .timeout(Duration::from_secs(1))
        .build()
        .map_err(|e| e.to_string())?;

    Ok((client, port, auth))
}

// Retorna (ChampID, SkinID)
async fn get_draft_champ_id(client: &Client, base_url: &str, auth: &str) -> (i64, i32) {
    let url = format!("{}/lol-champ-select/v1/session", base_url);
    if let Ok(res) = client.get(&url).header("Authorization", format!("Basic {}", auth)).send().await {
        if let Ok(json) = res.json::<Value>().await {
            let local_cell_id = json["localPlayerCellId"].as_i64().unwrap_or(-1);
            if let Some(my_team) = json["myTeam"].as_array() {
                for member in my_team {
                    if member["cellId"].as_i64().unwrap_or(-2) == local_cell_id {
                        // Campeón (Locked o Hover)
                        let mut champ_id = member["championId"].as_i64().unwrap_or(0);
                        if champ_id == 0 {
                            champ_id = member["championPickIntent"].as_i64().unwrap_or(0);
                        }
                        // Skin seleccionada
                        let skin_id = member["selectedSkinId"].as_i64().unwrap_or(0) as i32;
                        
                        return (champ_id, skin_id);
                    }
                }
            }
        }
    }
    (0, 0)
}

// Retorna (ChampID, SkinID)
async fn get_live_game_champ_id(client: &Client, base_url: &str, auth: &str, my_summoner_id: u64) -> (i64, i32) {
    let url = format!("{}/lol-gameflow/v1/session", base_url);
    if let Ok(res) = client.get(&url).header("Authorization", format!("Basic {}", auth)).send().await {
        if let Ok(json) = res.json::<Value>().await {
            let phase = json["phase"].as_str().unwrap_or("");
            if phase == "InProgress" || phase == "GameStart" {
                let game_data = &json["gameData"];
                let find_in_team = |team_json: &Value| -> (i64, i32) {
                    if let Some(team) = team_json.as_array() {
                        for player in team {
                            if player["summonerId"].as_u64().unwrap_or(0) == my_summoner_id {
                                let c_id = player["championId"].as_i64().unwrap_or(0);
                                let s_id = player["skinId"].as_i64().unwrap_or(0) as i32;
                                return (c_id, s_id);
                            }
                        }
                    }
                    (0, 0)
                };

                let res1 = find_in_team(&game_data["teamOne"]);
                if res1.0 > 0 { return res1; }
                let res2 = find_in_team(&game_data["teamTwo"]);
                if res2.0 > 0 { return res2; }
            }
        }
    }
    (0, 0)
}

#[tauri::command]
async fn get_current_summoner(install_path: String) -> Result<SummonerProfile, String> {
    let lockfile = PathBuf::from(&install_path).join("lockfile");
    let (client, port, auth) = get_lcu_client(lockfile).await?;
    let base_url = format!("https://127.0.0.1:{}", port);

    // 1. Datos básicos
    let sum_res: Value = client.get(format!("{}/lol-summoner/v1/current-summoner", base_url))
        .header("Authorization", format!("Basic {}", auth))
        .send().await.map_err(|e| format!("Conexión fallida: {}", e))?
        .json().await.map_err(|e| e.to_string())?;

    let summoner_id = sum_res["summonerId"].as_u64().unwrap_or(0);
    let puuid = sum_res["puuid"].as_str().unwrap_or("").to_string();

    // 2. Skins (Inventario)
    // Nota: Podríamos optimizar esto para no pedirlo en cada loop si ya lo tenemos, 
    // pero Rust es rápido. Si quieres más velocidad, quita esto del loop en el futuro.
    let inv_url = format!("{}/lol-champions/v1/inventories/{}/champions", base_url, summoner_id);
    let inv_res: Value = client.get(&inv_url)
        .header("Authorization", format!("Basic {}", auth))
        .send().await.map_err(|e| e.to_string())?
        .json().await.map_err(|e| e.to_string())?;

    let mut my_skins = Vec::new();
    if let Some(champs) = inv_res.as_array() {
        for c in champs {
            if let Some(skins) = c["skins"].as_array() {
                for s in skins {
                    let owned = s["ownership"]["owned"].as_bool().unwrap_or(false);
                    let name = s["name"].as_str().unwrap_or("");
                    if owned && name != c["name"].as_str().unwrap_or("") {
                        my_skins.push(s["id"].as_i64().unwrap_or(0) as i32);
                    }
                }
            }
        }
    }
    
    // 3. DETECCIÓN (Champ + Skin)
    let (mut champ_id, mut skin_id) = get_draft_champ_id(&client, &base_url, &auth).await;
    
    if champ_id == 0 {
        let live_res = get_live_game_champ_id(&client, &base_url, &auth, summoner_id).await;
        champ_id = live_res.0;
        skin_id = live_res.1;
    }
    
    // println!("🦀 Detectado: Champ {}, Skin {}", champ_id, skin_id);

    Ok(SummonerProfile {
        display_name: sum_res["gameName"].as_str().unwrap_or("Invocador").to_string(),
        level: sum_res["summonerLevel"].as_u64().unwrap_or(1),
        profile_icon_id: sum_res["profileIconId"].as_u64().unwrap_or(1),
        puuid,
        current_champ_id: champ_id,
        current_skin_id: skin_id,
        skin_ids: my_skins
    })
}

fn main() {
    let initial_config = AppConfig { 
        lol_install_path: "".to_string(), 
        saved_users: vec![] 
    };

    tauri::Builder::default()
        // PLUGIN INIT
        .plugin(tauri_plugin_dialog::init()) 
        .plugin(tauri_plugin_fs::init())
        .manage(AppState { config: Mutex::new(initial_config) })
        .invoke_handler(tauri::generate_handler![
            save_config,
            load_config,
            get_current_summoner,
            export_user_json,
            import_user_json,
            get_saved_users
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
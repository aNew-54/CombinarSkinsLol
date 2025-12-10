#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use base64::{Engine as _, engine::general_purpose};
use tauri::AppHandle;
use tauri::Manager;

// --- MODELOS ---
#[derive(Serialize, Deserialize, Debug, Clone)]
struct AppConfig {
    lol_install_path: String,
}

#[derive(Serialize, Debug)]
struct SummonerProfile {
    display_name: String,
    level: u64,
    profile_icon_id: u64,
    puuid: String,
    current_champ_id: i64,
    current_skin_id: i32, // NUEVO CAMPO
    skin_ids: Vec<i32>,
}

// --- CONFIGURACIÓN ---
#[tauri::command]
async fn save_config(app: AppHandle, path: String) -> Result<(), String> {
    let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    if !config_dir.exists() { let _ = fs::create_dir_all(&config_dir); }
    let config_file = config_dir.join("config.json");
    let config = AppConfig { lol_install_path: path };
    let json = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    fs::write(config_file, json).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn load_config(app: AppHandle) -> Result<AppConfig, String> {
    let config_file = app.path().app_config_dir().map_err(|e| e.to_string())?.join("config.json");
    if !config_file.exists() { return Err("No config".to_string()); }
    let content = fs::read_to_string(config_file).map_err(|e| e.to_string())?;
    let config: AppConfig = serde_json::from_str(&content).map_err(|e| e.to_string())?;
    Ok(config)
}

// --- LÓGICA RIOT ---
async fn get_lcu_client(lockfile_path: PathBuf) -> Result<(Client, String, String), String> {
    if !lockfile_path.exists() { return Err("Lockfile no encontrado".to_string()); }
    let content = fs::read_to_string(lockfile_path).map_err(|e| e.to_string())?;
    let parts: Vec<&str> = content.split(':').collect();
    let port = parts[2].to_string();
    let password = parts[3].to_string();
    let auth = general_purpose::STANDARD.encode(format!("riot:{}", password));
    
    let client = Client::builder()
        .danger_accept_invalid_certs(true)
        .timeout(Duration::from_secs(1)) // Timeout rápido para el loop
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
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![save_config, load_config, get_current_summoner])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
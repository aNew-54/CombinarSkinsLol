const { invoke } = window.__TAURI__.core;
const { open } = window.__TAURI__.dialog;

// --- CONFIGURACIÓN Y ESTADO ---
let APP_CONFIG = { lol_install_path: "" };
let CURRENT_USER = null;
let TEAM_MEMBERS = []; 

// Bases de datos locales
let SKINS_MAP = {};     // ID Skin -> Datos Skin
let CHROMA_MAP = {};    // ID Chroma -> ID Skin Padre
let SKINS_LIST = [];    // Array simple para búsquedas rápidas

// Control de UI
let lastBgUrl = "";
let isPolling = false;
let pollingInterval = null;

// Elementos DOM Principales
const header = document.getElementById('app-header');
const viewWelcome = document.getElementById('view-welcome');
const viewDashboard = document.getElementById('view-dashboard');
const viewSkins = document.getElementById('view-skins');
const bgLayer = document.getElementById('bg-layer');
const teamContainer = document.getElementById('team-container');

// Elementos DOM Galería
const inputSearchSkin = document.getElementById('input-search-skin');
const galleryGrid = document.getElementById('skins-gallery-grid');
const btnTabDashboard = document.getElementById('btn-tab-dashboard');
const btnTabSkins = document.getElementById('btn-tab-skins');
const btnManageUsers = document.getElementById('btn-manage-users');

// URLs
const CD_BASE = "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default";
const URL_SKINS_DB = `${CD_BASE}/v1/skins.json`;
const DEFAULT_BG = `${CD_BASE}/v1/map-assets/map11/map-assets/chaos_base_calldown.jpg`; 

// --- INICIO ---
window.addEventListener('DOMContentLoaded', async () => {
    try {
        await initDatabases();
        APP_CONFIG = await invoke('load_config');
        if (APP_CONFIG.lol_install_path) {
            initApp();
        }
    } catch (e) {
        console.log("Esperando configuración inicial...");
    }
});

async function initDatabases() {
    try {
        const res = await fetch(URL_SKINS_DB);
        const data = await res.json();
        
        SKINS_MAP = data;
        SKINS_LIST = Object.values(data); // Convertimos a array para poder filtrar fácil

        // INDEXADO DE CHROMAS
        SKINS_LIST.forEach(skin => {
            if (skin.chromas && skin.chromas.length > 0) {
                skin.chromas.forEach(chroma => {
                    CHROMA_MAP[chroma.id] = skin.id;
                });
            }
        });
        console.log("DB Skins lista.");
    } catch (e) { console.error("Error DB:", e); }
}

function initApp() {
    viewWelcome.classList.add('hidden');
    header.classList.remove('hidden'); // Mostrar barra superior
    
    // Por defecto vamos al dashboard
    switchTab('dashboard');
    updateTeamSlots(5);
    startAutoUpdate();
}

// --- SISTEMA DE PESTAÑAS (TABS) ---
function switchTab(tabName) {
    if (tabName === 'dashboard') {
        viewDashboard.classList.remove('hidden');
        viewSkins.classList.add('hidden');
        // Estilos botones (simple)
        btnTabDashboard.style.opacity = "1";
        btnTabSkins.style.opacity = "0.5";
    } else if (tabName === 'skins') {
        viewDashboard.classList.add('hidden');
        viewSkins.classList.remove('hidden');
        btnTabDashboard.style.opacity = "0.5";
        btnTabSkins.style.opacity = "1";
        
        // Renderizamos la galería la primera vez que entramos o siempre
        renderSkinsGallery(""); 
    }
}

btnTabDashboard.addEventListener('click', () => switchTab('dashboard'));
btnTabSkins.addEventListener('click', () => switchTab('skins'));

// --- SETUP ---
document.getElementById('btn-setup').addEventListener('click', async () => {
    try {
        const selected = await open({
            directory: true, multiple: false,
            defaultPath: 'C:\\Riot Games\\League of Legends'
        });
        if (selected) {
            APP_CONFIG.lol_install_path = selected;
            await invoke('save_config', { path: selected });
            initApp();
        }
    } catch (e) { alert("Error: " + e); }
});

// --- LOGICA DASHBOARD (Auto Update) ---
function startAutoUpdate() {
    if (pollingInterval) clearInterval(pollingInterval);
    loadUserData();
    pollingInterval = setInterval(async () => {
        if (!isPolling) await loadUserData();
    }, 500);
}

async function loadUserData() {
    // Si estamos en la pestaña de Skins, quizás queramos pausar el polling intenso,
    // pero para mantener las sinergias al día, lo dejaremos correr.
    isPolling = true;
    try {
        const data = await invoke('get_current_summoner', { installPath: APP_CONFIG.lol_install_path });
        
        // Actualizar UI Usuario
        const elName = document.getElementById('user-name');
        if(elName) elName.innerText = data.display_name;
        
        const elLvl = document.getElementById('user-level');
        if(elLvl) elLvl.innerText = data.level;
        
        const elSkins = document.getElementById('user-skins-count');
        if(elSkins) elSkins.innerText = data.skin_ids.length;
        
        const iconUrl = `${CD_BASE}/v1/profile-icons/${data.profile_icon_id}.jpg`;
        const imgIcon = document.getElementById('user-icon');
        if (imgIcon && imgIcon.src !== iconUrl) imgIcon.src = iconUrl;

        updateBackground(data);
        addMemberToTeam(0, data);
        CURRENT_USER = data;

    } catch (e) {
        const elName = document.getElementById('user-name');
        if(elName) elName.innerText = "Desconectado";
    } finally {
        isPolling = false;
    }
}

function updateBackground(data) {
    let finalUrl = DEFAULT_BG;
    let skinIdToSearch = data.current_skin_id;

    if (CHROMA_MAP[skinIdToSearch]) {
        skinIdToSearch = CHROMA_MAP[skinIdToSearch];
    }

    const skinData = SKINS_MAP[skinIdToSearch.toString()];

    if (skinData && skinData.splashPath) {
        const cleanPath = skinData.splashPath.toLowerCase().replace("/lol-game-data/assets", "");
        finalUrl = `${CD_BASE}${cleanPath}`;
    } else if (data.current_champ_id > 0) {
        const baseSkinId = (data.current_champ_id * 1000).toString();
        if (SKINS_MAP[baseSkinId]) {
            const cleanPath = SKINS_MAP[baseSkinId].splashPath.toLowerCase().replace("/lol-game-data/assets", "");
            finalUrl = `${CD_BASE}${cleanPath}`;
        }
    }

    if (finalUrl !== lastBgUrl) {
        lastBgUrl = finalUrl;
        const img = new Image();
        img.src = finalUrl;
        img.onload = () => {
            bgLayer.style.backgroundImage = `url('${finalUrl}')`;
            bgLayer.style.opacity = "0.4";
        };
    }
}

// --- LOGICA GALERÍA DE SKINS ---
inputSearchSkin.addEventListener('input', (e) => {
    const text = e.target.value;
    renderSkinsGallery(text);
});

function renderSkinsGallery(filterText) {
    if (!CURRENT_USER) {
        galleryGrid.innerHTML = '<p style="text-align:center; width:100%;">Conecta el cliente para ver tus skins.</p>';
        return;
    }

    const term = filterText.toLowerCase();
    
    // Filtramos: Solo skins que el usuario TIENE y que coinciden con la búsqueda
    // Convertimos los IDs del usuario a strings para comparar con el mapa
    const userSkinsSet = new Set(CURRENT_USER.skin_ids.map(id => id.toString()));

    const filtered = SKINS_LIST.filter(skin => {
        // 1. ¿El usuario tiene esta skin?
        // Nota: CommunityDragon a veces tiene IDs raros, pero lo básico debería coincidir
        if (!userSkinsSet.has(skin.id.toString())) return false;

        // 2. Si es una skin base (id termina en 000 generalmente), a veces queremos ocultarla o mostrarla
        // Vamos a mostrarlas todas por ahora.

        // 3. Filtro de texto
        if (term === "") return true;
        return skin.name.toLowerCase().includes(term);
    });

    // Limitar renderizado para rendimiento (ej: primeras 100 si no hay busqueda)
    const toRender = filtered.slice(0, 100); 

    galleryGrid.innerHTML = '';
    
    if(toRender.length === 0) {
        galleryGrid.innerHTML = '<p>No se encontraron skins.</p>';
        return;
    }

    toRender.forEach(skin => {
        if(!skin.tilePath) return; // Si no tiene imagen pequeña, saltar

        const cleanTile = skin.tilePath.toLowerCase().replace("/lol-game-data/assets", "");
        const imgUrl = `${CD_BASE}${cleanTile}`;

        const card = document.createElement('div');
        card.style.cssText = "background: rgba(0,0,0,0.5); border: 1px solid #444; padding: 5px; text-align: center;";
        card.innerHTML = `
            <img src="${imgUrl}" style="width: 100%; aspect-ratio: 1/1; object-fit: cover; border-radius: 4px;">
            <div style="font-size: 0.7rem; margin-top: 5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; height: auto">${skin.name}</div>
        `;
        galleryGrid.appendChild(card);
    });
}

// --- GESTIÓN DE USUARIOS (Botón) ---
if (btnManageUsers) {
    btnManageUsers.addEventListener('click', () => {
        // Aquí iría la lógica futura de exportar JSON o cambiar de cuenta
        alert("Gestión de Usuarios:\n\n- Exportar Datos\n- Añadir Cuenta\n\n(Funcionalidad pendiente de implementación backend)");
    });
}

// --- TEAM SLOTS ---
const selectSize = document.getElementById('team-size');
const btnRefresh = document.getElementById('btn-refresh');

if(btnRefresh) btnRefresh.addEventListener('click', () => { lastBgUrl=""; loadUserData(); }); 
if(selectSize) selectSize.addEventListener('change', (e) => { updateTeamSlots(parseInt(e.target.value)); });

function updateTeamSlots(size) {
    teamContainer.innerHTML = '';
    TEAM_MEMBERS = new Array(size).fill(null);
    for (let i = 0; i < size; i++) {
        const slot = document.createElement('div');
        slot.className = 'slot';
        slot.id = `slot-${i}`;
        
        if (i === 0 && CURRENT_USER) {
            renderSlot(slot, CURRENT_USER);
        } else {
            slot.innerHTML = `<span>+</span><small>Invitar</small>`;
            slot.onclick = () => alert("Invitar próximamente...");
        }
        teamContainer.appendChild(slot);
    }
}

function addMemberToTeam(index, data) {
    if (index >= TEAM_MEMBERS.length) return;
    TEAM_MEMBERS[index] = data;
    const slot = document.getElementById(`slot-${index}`);
    if (slot) renderSlot(slot, data);
}

function renderSlot(element, data) {
    element.classList.add('active');
    element.onclick = null;
    element.innerHTML = `
        <img src="${CD_BASE}/v1/profile-icons/${data.profile_icon_id}.jpg" 
             style="width:50px; border-radius:50%; border:1px solid #c8aa6e; margin-bottom:5px;">
        <span style="font-size:0.8rem; font-weight:bold; text-align:center; display:block;">${data.display_name}</span>
    `;
}
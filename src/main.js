const { invoke } = window.__TAURI__.core;
const { open } = window.__TAURI__.dialog;

// --- CONFIGURACIÓN Y ESTADO ---
let APP_CONFIG = { lol_install_path: "" };
let CURRENT_USER = null;
let TEAM_MEMBERS = []; 
let SAVED_USERS = []; 
let slotToInvite = -1;

// ESTADO DE SINERGIAS
let SKINLINES_MAP = {}; 
let SKINS_BY_THEME = {}; 
let currentSelectedThemeId = null; // <--- ESTADO GLOBAL PARA EVITAR PARPADEO

// Bases de datos locales
let SKINS_MAP = {}; 
let CHROMA_MAP = {}; 
let SKINS_LIST = []; 

// Control de UI
let lastBgUrl = "";
let isPolling = false;
let pollingInterval = null;

// ELEMENTOS DOM
const viewWelcome = document.getElementById('view-welcome');
const viewDashboard = document.getElementById('view-dashboard');
const viewSkins = document.getElementById('view-skins');
const bgLayer = document.getElementById('bg-layer');
const teamContainer = document.getElementById('team-container');
const header = document.getElementById('app-header');

// Menus
const btnManage = document.getElementById('btn-manage-users');
const dropdownManage = document.getElementById('manage-dropdown');
const modalInvite = document.getElementById('modal-invite');
const inviteListContainer = document.getElementById('invite-list-container');
const btnCloseModal = document.getElementById('btn-close-modal');

// Galería
const inputSearchSkin = document.getElementById('input-search-skin');
const galleryGrid = document.getElementById('skins-gallery-grid');
const btnTabDashboard = document.getElementById('btn-tab-dashboard');
const btnTabSkins = document.getElementById('btn-tab-skins');

// URLs
const CD_BASE = "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default";
const URL_SKINS_DB = `${CD_BASE}/v1/skins.json`;
const URL_SKINLINES = `${CD_BASE}/v1/skinlines.json`;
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

    try {
        SAVED_USERS = await invoke('get_saved_users');
    } catch (e) { console.error("Error usuarios guardados:", e); }
});

async function initDatabases() {
    try {
        const [skinsRes, linesRes] = await Promise.all([
            fetch(URL_SKINS_DB),
            fetch(URL_SKINLINES)
        ]);

        const skinsData = await skinsRes.json();
        const linesData = await linesRes.json();

        SKINS_MAP = skinsData;
        SKINS_LIST = Object.values(skinsData);

        // Mapear líneas de skins
        linesData.forEach(line => {
            SKINLINES_MAP[line.id] = line.name;
        });

        // Indexar Skins por Temática y Chromas
        SKINS_LIST.forEach(skin => {
            // Indexar Temáticas
            if (skin.skinLines) {
                skin.skinLines.forEach(line => {
                    if (!SKINS_BY_THEME[line.id]) SKINS_BY_THEME[line.id] = [];
                    SKINS_BY_THEME[line.id].push(skin.id);
                });
            }
            // Indexar Chromas
            if (skin.chromas) {
                skin.chromas.forEach(chroma => {
                    CHROMA_MAP[chroma.id] = skin.id;
                });
            }
        });

        console.log("DB Skins y Temáticas lista.");
    } catch (e) { console.error("Error DB:", e); }
}

function initApp() {
    viewWelcome.classList.add('hidden');
    header.classList.remove('hidden');
    switchTab('dashboard');
    
    // Inicializar slots según selección actual
    const savedSize = document.getElementById('team-size').value;
    updateTeamSlots(parseInt(savedSize));
    
    startAutoUpdate();
}

// --- POLLING & DATA ---
function startAutoUpdate() {
    if (pollingInterval) clearInterval(pollingInterval);
    loadUserData();
    pollingInterval = setInterval(async () => {
        if (!isPolling) await loadUserData();
    }, 1000); // 1 segundo es suficiente
}

async function loadUserData() {
    isPolling = true;
    try {
        const data = await invoke('get_current_summoner', { installPath: APP_CONFIG.lol_install_path });
        
        document.getElementById('user-name').innerText = data.display_name;
        document.getElementById('user-level').innerText = data.level;
        document.getElementById('user-skins-count').innerText = data.skin_ids.length;
        
        const iconUrl = `${CD_BASE}/v1/profile-icons/${data.profile_icon_id}.jpg`;
        const imgIcon = document.getElementById('user-icon');
        if (imgIcon && imgIcon.src !== iconUrl) imgIcon.src = iconUrl;

        updateBackground(data);
        
        // Actualizar miembro principal (Slot 0)
        addMemberToTeam(0, data);
        CURRENT_USER = data;

    } catch (e) {
        console.log(e)
        document.getElementById('user-name').innerText = "Desconectado";
    } finally {
        isPolling = false;
    }
}

function updateBackground(data) {
    let finalUrl = DEFAULT_BG;
    let skinId = data.current_skin_id;

    if (CHROMA_MAP[skinId]) skinId = CHROMA_MAP[skinId];
    
    const skinData = SKINS_MAP[skinId.toString()];
    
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
        };
    }
}

// --- TEAM & SLOTS (CORE FIX) ---

const selectSize = document.getElementById('team-size');
const btnRefresh = document.getElementById('btn-refresh');

btnRefresh.addEventListener('click', () => { lastBgUrl=""; loadUserData(); }); 
selectSize.addEventListener('change', (e) => { 
    // Al cambiar tamaño, reseteamos el tema seleccionado para evitar inconsistencias
    currentSelectedThemeId = null;
    updateTeamSlots(parseInt(e.target.value)); 
});

function addMemberToTeam(index, data) {
    if (index >= TEAM_MEMBERS.length) return;
    
    // Solo actualizamos si realmente cambió algo (optimización simple)
    // Pero como necesitamos redibujar por temas, lo dejamos pasar
    TEAM_MEMBERS[index] = data;
    
    // Obtenemos tamaño actual
    const size = parseInt(selectSize.value);
    updateTeamSlots(size); 
}

function updateTeamSlots(size) {
    // Sincronizar tamaño del array si es necesario
    if (TEAM_MEMBERS.length !== size) {
        const newArr = new Array(size).fill(null);
        TEAM_MEMBERS.forEach((m, i) => { if(i < size) newArr[i] = m; });
        TEAM_MEMBERS = newArr;
    }

    teamContainer.innerHTML = '';
    
    for (let i = 0; i < size; i++) {
        const slot = document.createElement('div');
        slot.className = 'slot';
        slot.id = `slot-${i}`;
        
        if (TEAM_MEMBERS[i]) {
            renderSlot(slot, TEAM_MEMBERS[i], i);
        } else {
            slot.innerHTML = `<span style="font-size:2rem; color:#444">+</span><small>Invitar</small>`;
            slot.onclick = () => openInviteModal(i);
        }
        teamContainer.appendChild(slot);
    }
    
    updateSynergyCalculator();
}

// Renderizado de slot individual (Aquí ocurre la magia de las skins)
function renderSlot(element, data, index) {
    element.classList.add('active');
    element.onclick = null;
    
    let html = `
        <img src="${CD_BASE}/v1/profile-icons/${data.profile_icon_id}.jpg" 
             style="width:50px; border-radius:50%; border:2px solid #c8aa6e; margin-bottom:5px;">
        <span style="font-size:0.9rem; font-weight:bold; text-align:center; display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; width:100%;">${data.display_name}</span>
    `;

    // AGREGAR LÓGICA DE QUITAR (Excepto slot 0)
    if (index > 0) {
        element.title = "Click para quitar";
        element.style.cursor = "pointer";
        element.onclick = () => {
             if(confirm(`¿Quitar a ${data.display_name}?`)) {
                 TEAM_MEMBERS[index] = null;
                 const size = parseInt(selectSize.value);
                 updateTeamSlots(size);
             }
        };
    }

    // --- FIX PARPADEO: Renderizar Skins Sugeridas INMEDIATAMENTE ---
    if (currentSelectedThemeId) {
        const matchingSkins = getMatchingSkinsForUser(data, currentSelectedThemeId);
        if (matchingSkins.length > 0) {
            let skinsHtml = `<div class="slot-skins-suggestion">`;
            matchingSkins.forEach(skin => {
                const tileUrl = CD_BASE + skin.tilePath.toLowerCase().replace("/lol-game-data/assets", "");
                skinsHtml += `<img src="${tileUrl}" class="mini-skin" title="${skin.name}">`;
            });
            skinsHtml += `</div>`;
            html += skinsHtml;
        }
    }

    element.innerHTML = html;
}

function getMatchingSkinsForUser(userData, themeId) {
    if (!userData || !userData.skin_ids) return [];
    
    return userData.skin_ids
        .map(id => SKINS_MAP[id.toString()])
        .filter(skin => {
            if (!skin || !skin.skinLines) return false;
            return skin.skinLines.some(line => line.id === themeId);
        });
}

// --- SYNERGY LOGIC ---

function updateSynergyCalculator() {
    const synergySection = document.getElementById('synergy-section');
    const themeList = document.getElementById('theme-list');
    const countSpan = document.getElementById('theme-match-count');
    
    // 1. Filtrar miembros activos
    const activeMembers = TEAM_MEMBERS.filter(m => m !== null);
    const requiredSize = parseInt(selectSize.value);

    // FIX: Solo mostrar si el equipo está COMPLETO
    if (activeMembers.length < requiredSize) {
        synergySection.classList.add('hidden');
        currentSelectedThemeId = null; // Resetear si se va alguien
        return;
    }

    // 2. Calcular Intersección
    let playerThemes = [];
    activeMembers.forEach(member => {
        let myThemes = new Set();
        member.skin_ids.forEach(skinId => {
            const skinData = SKINS_MAP[skinId.toString()];
            if (skinData && skinData.skinLines) {
                skinData.skinLines.forEach(line => myThemes.add(line.id));
            }
        });
        playerThemes.push(myThemes);
    });

    let commonThemes = playerThemes[0] || new Set(); 
    for (let i = 1; i < playerThemes.length; i++) {
        commonThemes = new Set(
            [...commonThemes].filter(x => playerThemes[i].has(x))
        );
    }

    // 3. Renderizar botones
    if (commonThemes.size > 0) {
        synergySection.classList.remove('hidden');
        themeList.innerHTML = '';
        countSpan.innerText = commonThemes.size;

        commonThemes.forEach(themeId => {
            let name = SKINLINES_MAP[themeId] || "Desconocido";
            if (name === "Base" || name === "Standard") return; 

            const btn = document.createElement('button');
            btn.className = 'theme-btn';
            if (themeId === currentSelectedThemeId) btn.classList.add('active');
            btn.innerText = name;
            
            // AL CLICAR: Solo actualizamos el estado global y repintamos
            btn.onclick = () => {
                currentSelectedThemeId = themeId;
                updateTeamSlots(requiredSize); // Repinta todo con las nuevas skins
            };
            themeList.appendChild(btn);
        });
    } else {
        synergySection.classList.remove('hidden');
        themeList.innerHTML = '<p style="color:#666;">Sin coincidencias.</p>';
        countSpan.innerText = "0";
    }
}

// --- GESTIÓN DE MODALES Y MENUS ---

function openInviteModal(index) {
    slotToInvite = index;
    modalInvite.classList.remove('hidden');
    renderInviteList();
}

function renderInviteList() {
    inviteListContainer.innerHTML = '';
    if (SAVED_USERS.length === 0) {
        inviteListContainer.innerHTML = '<p style="text-align:center; color:#888;">No hay usuarios importados.</p>';
        return;
    }

    SAVED_USERS.forEach(user => {
        // Evitar duplicados
        if (TEAM_MEMBERS.some(m => m && m.display_name === user.display_name)) return;

        const row = document.createElement('div');
        row.style.cssText = "display:flex; align-items:center; gap:10px; padding:10px; background:#1e2328; border:1px solid #333; margin-bottom:5px; cursor:pointer;";
        row.innerHTML = `
            <img src="${CD_BASE}/v1/profile-icons/${user.profile_icon_id}.jpg" style="width:30px; border-radius:50%;">
            <span style="color:#f0e6d2;">${user.display_name}</span>
        `;
        row.onclick = () => {
            addMemberToTeam(slotToInvite, user);
            modalInvite.classList.add('hidden');
        };
        inviteListContainer.appendChild(row);
    });
}

// Cerrar modales
btnCloseModal.onclick = () => modalInvite.classList.add('hidden');
modalInvite.onclick = (e) => { if(e.target===modalInvite) modalInvite.classList.add('hidden'); };

btnManage.onclick = (e) => { e.stopPropagation(); dropdownManage.classList.toggle('hidden'); };
document.onclick = (e) => { if(!btnManage.contains(e.target)) dropdownManage.classList.add('hidden'); };

// Exportar/Importar
document.getElementById('btn-export-json').addEventListener('click', async () => {
    if (!CURRENT_USER) return alert("Debes iniciar sesión en el LoL primero.");
    
    try {
        // Preparamos el objeto UserProfile para Rust
        const profile = {
            summoner_id: CURRENT_USER.summoner_id ? CURRENT_USER.summoner_id.toString() : "0",
            display_name: CURRENT_USER.display_name,
            level: CURRENT_USER.level,
            profile_icon_id: CURRENT_USER.profile_icon_id,
            skin_ids: CURRENT_USER.skin_ids // Array de números
        };

        const result = await invoke('export_user_json', { user: profile });
        alert(result); // Mensaje de éxito de Rust
        dropdownManage.classList.add('hidden');
    } catch (e) {
        if(e.includes("cancelada")) return; // Ignorar si el usuario canceló
        alert("Error al exportar: " + e);
    }
});

document.getElementById('btn-import-json').onclick = async () => {
    try {
        SAVED_USERS = await invoke('import_user_json');
        alert(`Usuarios cargados: ${SAVED_USERS.length}`);
    } catch(e) { if(!e.includes("seleccionaron")) alert(e); }
};

// Tabs y Setup
document.getElementById('btn-setup').onclick = async () => {
    try {
        const path = await open({ directory:true, defaultPath: 'C:\\Riot Games\\League of Legends' });
        if(path) {
            APP_CONFIG.lol_install_path = path;
            await invoke('save_config', { path });
            initApp();
        }
    } catch(e) { alert(e); }
};

function switchTab(name) {
    if (name === 'dashboard') {
        viewDashboard.classList.remove('hidden');
        viewSkins.classList.add('hidden');
        btnTabDashboard.classList.add('active-tab');
        btnTabSkins.classList.remove('active-tab');
    } else {
        viewDashboard.classList.add('hidden');
        viewSkins.classList.remove('hidden');
        btnTabDashboard.classList.remove('active-tab');
        btnTabSkins.classList.add('active-tab');
        renderSkinsGallery("");
    }
}
btnTabDashboard.onclick = () => switchTab('dashboard');
btnTabSkins.onclick = () => switchTab('skins');

// Buscador Galería
inputSearchSkin.addEventListener('input', (e) => renderSkinsGallery(e.target.value));

function renderSkinsGallery(term) {
    if (!CURRENT_USER) { galleryGrid.innerHTML = "<p>Conecta usuario</p>"; return; }
    
    term = term.toLowerCase();
    const userIds = new Set(CURRENT_USER.skin_ids.map(x => x.toString()));
    
    const filtered = SKINS_LIST.filter(s => 
        userIds.has(s.id.toString()) && 
        (term === "" || s.name.toLowerCase().includes(term))
    ).slice(0, 50);

    galleryGrid.innerHTML = '';
    filtered.forEach(s => {
        if(!s.tilePath) return;
        const url = CD_BASE + s.tilePath.toLowerCase().replace("/lol-game-data/assets", "");
        const div = document.createElement('div');
        div.className = 'skin-card';
        div.innerHTML = `<img src="${url}" loading="lazy"><div style="padding:5px; font-size:0.8rem; text-align:center;">${s.name}</div>`;
        galleryGrid.appendChild(div);
    });
}
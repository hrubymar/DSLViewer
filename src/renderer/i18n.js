'use strict';
/** UI localization: English (default), Czech, Croatian. */
const I18N = {
  en: {
    open: 'Open', folder: 'Folder', save: 'Save', export: 'Export',
    recent: 'Recent', example: 'Example',
    openFile: 'Open file (Ctrl+O)', openFolder: 'Open folder (Ctrl+Shift+O)',
    saveFile: 'Save (Ctrl+S)', exportTitle: 'Export diagram / workspace',
    recentFiles: 'Recent files', examples: 'Example workspaces',
    layoutMode: 'Layout mode', editorOnly: 'Editor only (Ctrl+1)',
    split: 'Editor and diagram (Ctrl+2)', diagramOnly: 'Diagram only (Ctrl+3)',
    downloadInstall: 'Download and install', later: 'Later',
    explorer: 'File explorer (Ctrl+B)', modelPanel: 'Model: objects, relationships, views',
    docs: 'Documentation and ADRs', settings: 'Settings (Ctrl+,)',
    rescan: 'Rescan folder', expandAll: 'Expand all', collapseAll: 'Collapse all',
    hidePanel: 'Hide panel (Ctrl+B)', searchPlaceholder: 'Search file, view, object…',
    modelSearchPlaceholder: 'Search object, relationship, view…',
    problems: 'Problems', all: 'All', errors: 'Errors', warnings: 'Warnings',
    prevView: 'Previous view (Alt+←)', nextView: 'Next view (Alt+→)',
    zoomOut: 'Zoom out (Ctrl+−)', zoomIn: 'Zoom in (Ctrl++)', fit: 'Fit to window (Ctrl+0)',
    minimap: 'Show/hide minimap', resetLayout: 'Reset manual layout of this view',
    objects: 'Objects', relationships: 'Relationships', views: 'Views',
    scannedNote: 'Found by text scan (validator: 0 objects)',
    showAll: 'Show all', noFolder: 'No folder open. Use “Open folder”.',
    noDslFiles: 'No .dsl files', includedIn: 'included in',
    elements: 'elements', rels: 'relationships', viewCount: 'views',
    language: 'Language', appearance: 'Appearance',
    general: 'General', version: 'Version',
    system: 'System', light: 'Light', dark: 'Dark',
    unsaved: '● unsaved', model: 'Model',
  },
  cs: {
    open: 'Otevřít', folder: 'Složka', save: 'Uložit', export: 'Export',
    recent: 'Nedávné', example: 'Příklad',
    openFile: 'Otevřít soubor (Ctrl+O)', openFolder: 'Otevřít složku (Ctrl+Shift+O)',
    saveFile: 'Uložit (Ctrl+S)', exportTitle: 'Exportovat diagram / workspace',
    recentFiles: 'Nedávné soubory', examples: 'Ukázkové workspace',
    layoutMode: 'Režim rozložení', editorOnly: 'Jen editor (Ctrl+1)',
    split: 'Editor i diagram (Ctrl+2)', diagramOnly: 'Jen diagram (Ctrl+3)',
    downloadInstall: 'Stáhnout a nainstalovat', later: 'Později',
    explorer: 'Průzkumník souborů (Ctrl+B)', modelPanel: 'Model: objekty, vazby, pohledy',
    docs: 'Dokumentace a ADR', settings: 'Nastavení (Ctrl+,)',
    rescan: 'Znovu načíst složku', expandAll: 'Rozbalit vše', collapseAll: 'Sbalit vše',
    hidePanel: 'Skrýt panel (Ctrl+B)', searchPlaceholder: 'Hledat soubor, pohled, objekt…',
    modelSearchPlaceholder: 'Hledat objekt, vazbu, pohled…',
    problems: 'Problémy', all: 'Vše', errors: 'Chyby', warnings: 'Varování',
    prevView: 'Předchozí pohled (Alt+←)', nextView: 'Další pohled (Alt+→)',
    zoomOut: 'Oddálit (Ctrl+−)', zoomIn: 'Přiblížit (Ctrl++)', fit: 'Přizpůsobit oknu (Ctrl+0)',
    minimap: 'Zobrazit/skrýt minimapu', resetLayout: 'Zrušit ruční rozmístění tohoto pohledu',
    objects: 'Objekty', relationships: 'Vazby', views: 'Pohledy',
    scannedNote: 'Nalezeno textovým skenem (validátor: 0 objektů)',
    showAll: 'Zobrazit vše', noFolder: 'Žádná složka není otevřená. Použij „Otevřít složku“.',
    noDslFiles: 'Žádné .dsl soubory', includedIn: 'zahrnuto v',
    elements: 'prvků', rels: 'vztahů', viewCount: 'pohledů',
    language: 'Jazyk', appearance: 'Vzhled',
    general: 'Obecné', version: 'Verze',
    system: 'Podle systému', light: 'Světlý', dark: 'Tmavý',
    unsaved: '● neuloženo', model: 'Model',
  },
  hr: {
    open: 'Otvori', folder: 'Mapa', save: 'Spremi', export: 'Izvoz',
    recent: 'Nedavno', example: 'Primjer',
    openFile: 'Otvori datoteku (Ctrl+O)', openFolder: 'Otvori mapu (Ctrl+Shift+O)',
    saveFile: 'Spremi (Ctrl+S)', exportTitle: 'Izvezi dijagram / radni prostor',
    recentFiles: 'Nedavne datoteke', examples: 'Primjeri radnih prostora',
    layoutMode: 'Način rasporeda', editorOnly: 'Samo uređivač (Ctrl+1)',
    split: 'Uređivač i dijagram (Ctrl+2)', diagramOnly: 'Samo dijagram (Ctrl+3)',
    downloadInstall: 'Preuzmi i instaliraj', later: 'Kasnije',
    explorer: 'Istraživač datoteka (Ctrl+B)', modelPanel: 'Model: objekti, veze, prikazi',
    docs: 'Dokumentacija i ADR', settings: 'Postavke (Ctrl+,)',
    rescan: 'Ponovno učitaj mapu', expandAll: 'Proširi sve', collapseAll: 'Skupi sve',
    hidePanel: 'Sakrij panel (Ctrl+B)', searchPlaceholder: 'Traži datoteku, prikaz, objekt…',
    modelSearchPlaceholder: 'Traži objekt, vezu, prikaz…',
    problems: 'Problemi', all: 'Sve', errors: 'Pogreške', warnings: 'Upozorenja',
    prevView: 'Prethodni prikaz (Alt+←)', nextView: 'Sljedeći prikaz (Alt+→)',
    zoomOut: 'Umanji (Ctrl+−)', zoomIn: 'Uvećaj (Ctrl++)', fit: 'Prilagodi prozoru (Ctrl+0)',
    minimap: 'Prikaži/sakrij minimapu', resetLayout: 'Resetiraj ručni raspored ovog prikaza',
    objects: 'Objekti', relationships: 'Veze', views: 'Prikazi',
    scannedNote: 'Pronađeno tekstualnim skeniranjem (validator: 0 objekata)',
    showAll: 'Prikaži sve', noFolder: 'Nijedna mapa nije otvorena. Koristi „Otvori mapu“.',
    noDslFiles: 'Nema .dsl datoteka', includedIn: 'uključeno u',
    elements: 'elemenata', rels: 'veza', viewCount: 'prikaza',
    language: 'Jezik', appearance: 'Izgled',
    general: 'Općenito', version: 'Verzija',
    system: 'Prema sustavu', light: 'Svijetlo', dark: 'Tamno',
    unsaved: '● nespremljeno', model: 'Model',
  },
};
let currentLang = localStorage.getItem('language') || 'en';
if (!I18N[currentLang]) currentLang = 'en';
function t(key) { return (I18N[currentLang] && I18N[currentLang][key]) || I18N.en[key] || key; }
function applyI18n() {
  document.documentElement.lang = currentLang;
  document.querySelectorAll('[data-i18n]').forEach(el => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-title]').forEach(el => {
    el.title = t(el.dataset.i18nTitle);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
}

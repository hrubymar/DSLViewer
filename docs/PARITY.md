# Parity audit vs structurizr/structurizr

Datum: 2026-12-23 · DSLViewer 0.6.1 · upstream commit `415f497` (2026-12-12)
Metoda: `node tools/parity.js` proti lokálnímu checkoutu originálu
(bez JVM: upstream DSL fixture + golden DSL/JSON páry + JSON round-trip).
Přímé porovnání výstupu Java parseru na stejných vstupech zatím neproběhlo
(v prostředí není Java), takže čísla níže jsou dolní odhad shody, ne důkaz
bitové parity.

## Měřitelné výsledky

| Kontrola | Výsledek |
|---|---|
| Upstream DSL fixture (107 souborů) | 107/107 parsováno bez pádu, 77 bez varování, 79 s prvky, 43 s pohledy |
| Golden pár groups.dsl/.json | prvky 8/8, vztahy 7/7, pohledy 3/3 |
| Golden pár amazon-web-services | prvky 13/13, pohledy 1/1, vztahy 7 vs 4 (implied u deployment instancí navíc) |
| JSON import + round-trip (7 upstream workspace) | 7/7 beze ztrát v počtech prvků/vztahů/pohledů |
| Big Bank JSON | 51 prvků, 42 vztahů, 8 pohledů, round-trip OK |

Prázdný výsledek u 22 fixture je převážně správně: include fragmenty bez
`workspace` obalu (people-and-software-systems, details, styles-people…),
error-case fixture (unexpected-tokens-*) a vědomě neportované
`!script`/`!plugin`/extends z URL. Největší kategorie varování
(244× neznámý token) pochází hlavně z těchto fragmentů parsovaných
samostatně, ne z reálných workspace souborů.

## Shoda podle modulů originálu

| Modul originálu | Stav v DSLVieweru |
|---|---|
| core (model, views, styly) | Částečná: datový model a view resolution ano; chybí hydrate/trim pravidla, validace unikátnosti jmen, část defaultů v JSON |
| dsl (parser) | Dobrá pro běžné DSL: prvky, vztahy, archetypy vč. default, `!include` soubor/adresář, `!const`/`!var`, identifikátory, `!elements`, `!element`, implied relationships (výchozí jako originál), `!docs`/`!decisions`, lokální extends. Chybí: `!script`, `!plugin`, `!components`, `!relationships`, extends/include z URL, přesné chybové hlášky |
| export | Mermaid, PlantUML C4 + legenda, DOT, WSD, Ilograph, JSON, téma, DSL, SVG/PNG. Chybí: PlantUML Structurizr styl, animace jako rámce, statický web, Kroki |
| import | Dokumentace a ADR (Markdown) ano; obrázky/Kroki/Mermaid/PlantUML image views jen jako zdroj, bez renderu |
| inspection | Většina pravidel ano (subset ~20), chybí severity strategie a embedded view pravidla |
| client (Workspace API) | Neportováno (push/pull/lock, šifrování) |
| component (finder) | Neportováno |
| autolayout (Graphviz) | Vlastní vrstvený layout, ne Graphviz; kvalita hran/routing slabší |
| themes (16 témat, 5 509 ikon) | Styly a téma JSON ano, balíček ikon ne |
| application (server + web UI) | Vědomě neportováno; místo toho Electron desktop (editor se zvýrazněním, složky, auto-reload, aktualizace) |

## Verdikt

Pro **běžné C4 workspace v DSL/JSON** (model, pohledy, styly, dokumentace,
exporty) implementace originálu odpovídá funkčně, ne bitově: stejné soubory
se otevřou a dají stejné prvky/pohledy, drobné rozdíly jsou v implied
vztazích u deploymentu, názvech instancí a layoutu diagramů.
Pro **plnou paritu** chybí hlavně: skriptování a pluginy v DSL, component
finder, Workspace API klient, témata s ikonami, ruční layout diagramů
(fáze 6) a serverová část (vědomě mimo rozsah).

## Opravy z tohoto auditu (0.6.1)

- `workspace extends` merge padal na chybějících properties/styles rodiče.
- `!docs`/`!decisions` bloky `{ exclude "…" }` se neparsovaly.
- Image pohledy (`plantuml`/`mermaid`/`kroki`/`image` v těle pohledu).
- Nequotované tagy na konci prvku/vztahu (`… "desc" Future`).
- Kanonické `!element Typ://Cesta/K/Prvku`.
- Implied relationships zapnuté výchoze jako v originálu
  (CreateImpliedRelationshipsUnlessAnyRelationshipExists).
- Duplicitní identifikátor už nevytváří cyklus rodičů (pád parseru).

## Audit 2026-12-23 (0.11.1)

- Parita beze změny: 107/107 fixture bez pádu, 77 bez varování,
  golden groups přesně, AWS vztahy 7 vs 4 (implied u deployment
  instancí), 7/7 JSON round-trip. Všech 97 pohledů z fixture jde
  vykreslit i exportovat všemi formáty bez pádu.
- Fuzzing (2 000 mutací big-bank.dsl): našel TypeError v parseru
  při čtení za EOF (401 případů) — opraveno clampem v `next()`,
  po opravě jen srozumitelné chyby parsování.
- Výkon: render pohledu s 835 prvky/1 220 vztahy trval 4,6 s
  (countCrossings O(E²) s lineárním hledáním vrstvy) — po přepsání
  na inverze merge-sortem 73 ms. Parse 8 ms, inspekce <1 ms.
- Bezpečnost/kód (review main/preload/updater/folder/renderer):
  opraveno path traversal v load-example (whitelist), XSS přes ID
  prvku ve statusu, chybějící will-navigate/setWindowOpenHandler,
  symlink obcházení isInsideFolder (realpath), IPC čtení/zápis/
  watch omezeno na .dsl/.json, race v parse() (sekvenční guard),
  JSON.parse localStorage bez try/catch, open/save bez ošetření
  chyb, divider offset, dvojklik instalace aktualizace, EXDEV
  fallback u AppImage, updater streamuje do souboru se stropem
  500 MB místo držení instalátoru v paměti.
- Známé zbývající: scan složky blokuje main proces (až 500 souborů
  synchronně), zvýrazňování celého souboru při scrollu editoru,
  IPC stále umožňuje číst/zapisovat libovolný .dsl/.json soubor
  (renderer je lokální, CSP + sandbox drží).

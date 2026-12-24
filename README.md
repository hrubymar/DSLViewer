# DSLViewer

Prohlížeč a editor Structurizr DSL — přepis [Structurizr](https://github.com/structurizr/structurizr) („models as code"
pro [C4 model](https://c4model.com)) z Javy do **Node.js + Electronu**.
Původní repo je monorepo s ~52 tisíci řádky Java kódu (core, DSL parser,
exporty, Spring Boot aplikace…); podrobný rozbor je v
[docs/ANALYSIS.md](docs/ANALYSIS.md).

Aktuální verze je **0.30.7**. Není to 1:1 kopie celého serveru: DSL editor
s živým náhledem diagramu, parser, exporty, CLI a MCP server. Co chybí,
je poctivě vypsané níže a v roadmapě v analýze.

## Spuštění

```bash
npm install
npm start          # Electron aplikace (Windows / macOS / Linux)
npm test           # testy (node:test; vyžaduje npm install — elkjs je runtime závislost)
```

Balíčky pro jednotlivé platformy (electron-builder):

```bash
npm run dist:linux   # AppImage
npm run dist:win     # NSIS instalátor
npm run dist:mac     # dmg
```

## CLI

```bash
node bin/structurizr.js validate examples/big-bank.dsl
node bin/structurizr.js inspect  examples/big-bank.dsl
node bin/structurizr.js list     examples/big-bank.dsl
node bin/structurizr.js export   examples/big-bank.dsl -format mermaid -output out/
node bin/structurizr.js export   examples/big-bank.dsl -format plantuml
node bin/structurizr.js export   examples/big-bank.dsl -format json
node bin/structurizr.js export   examples/big-bank.dsl -format staticsite -output out/
node bin/structurizr.js merge    examples/big-bank.dsl jiny.json -output merged.json
node bin/structurizr.js components adresar-s-kodem/
node bin/structurizr.js push     examples/big-bank.dsl -id N -key K
node bin/structurizr.js pull     -id N -key K -output workspace.json
node bin/structurizr.js lock     -id N -key K
node bin/structurizr.js unlock   -id N -key K
```

Formáty exportu: `mermaid`, `plantuml` (C4-PlantUML), `dot` (Graphviz),
`svg`, `websequencediagrams`, `ilograph`, `theme` (téma JSON), `json`
(Structurizr JSON), `dsl` (regenerované DSL) a `staticsite` (statický web,
vyžaduje `-output adresář`). `push`/`pull`/`lock`/`unlock` mluví se
Structurizr Workspace API (klíč přes `-key` nebo env `STRUCTURIZR_*`),
`merge` přebírá layout z jiného JSON a `components` je component finder
pro TS/JS kód.

## Co umí

- **DSL parser** (`src/core/parser.js`, čistý Node, bez závislostí):
  `workspace`, `model`, `views`; `person`, `softwareSystem`, `container`,
  `component`, custom `element`, `group`, `deploymentEnvironment`,
  `deploymentNode`, `infrastructureNode`, `containerInstance`,
  `softwareSystemInstance`, `instanceOf`, `deploymentGroup`; vztahy včetně
  vztahů uvnitř bloku prvku, `this`, archetypy prvků i vztahů
  (`a --https-> b`), `!const`/`!var` + `${...}`, `!include` souborů,
  `!identifiers flat|hierarchical`, `!elements` (bulk operace),
  `impliedRelationships`, `a -/> b` (no-relationship), tags/url/properties/
  perspectives/healthCheck.
- **Pohledy**: systemLandscape, systemContext, container, component,
  deployment, dynamic, filtered, custom, image; `include`/`exclude`
  (včetně `*`, `a->b`, `a.*`, `element.tag==X`), `autoLayout`, `animation`,
  `styles` (element/relationship), `themes`, `branding`.
  Vztahy se v pohledech mapují na viditelné předky (container vztah se
  v system context ukáže jako vztah systémů) jako v originále.
- **Diagram**: vlastní SVG renderer, layout a ortogonální routing hran
  počítá ELK (Eclipse Layout Kernel, viz níže), hranice systému,
  vnořené deployment nody, boxy skupin (`group`), styly podle tagů,
  všech 15 tvarů prvků (Box, RoundedBox, Circle, Ellipse, Hexagon,
  Diamond, Cylinder, Pipe, Person, Robot, Folder, WebBrowser,
  MobileDevicePortrait/Landscape, Component), branding (logo/písmo) a
  terminology v SVG. Kroky `animation` se zobrazují jako statické
  číslované odznaky u prvků (s CSS pulzem v SVG) — přehrávání kroků
  v UI zatím není.
- **Inspekce**: podmnožina pravidel ze `structurizr-inspection`
  (chybějící popisy/technologie, neznámé reference, osamocené prvky…).
- **Electron UI**: editor s čísly řádků, živé parsování, přepínání pohledů,
  zoom/fit, panel nálezů, otevření/uložení DSL, export SVG/PNG/Mermaid/
  PlantUML/DOT/JSON/DSL, příklady, rozpracovaný dokument se drží v localStorage.
  `contextIsolation` + sandbox, renderer nemá Node.
- **Načtení celé složky** (od 0.3.0, jako Structurizr local): tlačítko
  **Otevřít složku** rekurzivně najde všechny `.dsl` soubory (kromě
  `node_modules`/`.git`/`dist`), v postranním panelu je strom souborů
  seskupených podle adresářů (`workspace.dsl` první) a pod každým souborem
  jeho pohledy — kliknutím se soubor otevře rovnou na daném pohledu.
  Panel má hledání a tlačítko pro znovu načtení složky.
- **Ovládání diagramu přímo v pohledu** (od 0.3.0): plovoucí `−` / procenta /
  `+` / `Fit` vpravo dole, zoom Ctrl+kolečkem a posun tažením myši.
- **Nastavení** (od 0.4.0, tlačítko ⚙ nebo Ctrl+,): záložka **Obecné**
  s volbou vzhledu světlý / tmavý / podle systému a záložka **Verze**
  s aktuální verzí, ruční kontrolou aktualizace a instalací nové verze.
- **`!include` modely** (opraveno v 0.4.0): `!include` umí soubor i celý
  adresář (rekurzivně, jako originál), vnořené include se řeší relativně
  k souboru, který je obsahuje, a `!var` se vyhodnocuje postupně — stejný
  model soubor lze zahrnout opakovaně s jinou hodnotou proměnné. Ve stromu
  složky jsou include fragmenty označené a pohledy zahrnujícího souboru
  počítají i s prvky z includů.
- **Fáze 1–3 z analýzy** (0.5.0): import Structurizr JSON a JSON round-trip
  (`.json` workspace v aplikaci, CLI i složce), default archetypy,
  `!element`, lokální `workspace extends`, exporty WebSequenceDiagrams,
  Ilograph a téma JSON, legenda v PlantUML. Postup je v `docs/ANALYSIS.md`
  kapitola 10.
- **Fáze 4–5 z analýzy** (0.6.0): `!docs`/`!decisions` import Markdown
  dokumentace a ADR s prohlížečem v UI, rozšířená inspekce podle
  originálu, zvýraznění syntaxe v editoru, auto-reload souboru při změně
  na disku a nedávné soubory.
- **Panel a ruční layout** (0.7.0): boční panel se zobrazuje/skrývá
  tlačítkem Panel nebo Ctrl+B, strom souborů a pohledů je sbalitelný;
  prvky diagramu jdou přetahovat myší a pozice se pamatuje per pohled
  (Reset layoutu v ovládání diagramu).
- **Automatický layout** (0.8.0, od 0.20.0 ELK): layout a routing hran
  počítá Eclipse Layout Kernel (elkjs, layered algoritmus, ortogonální
  hrany se zaoblenými ohyby). Popisky hran dostává ELK s reálnými
  rozměry, takže je umisťuje bez překryvů; hranice systému je vnořený
  uzel hierarchie. Respektuje `autoLayout` směr i rank/node separation
  z DSL. Původní vlastní Sugiyama layout zůstává jako fallback při
  selhání ELK a pro husté/velké grafy nad prahem složitosti, kde by ELK
  blokoval hlavní proces desítky sekund (fallback, případně mřížka,
  doběhne v jednotkách sekund a plátno zůstává omezené); deployment
  pohledy a ruční rozmístění mají vlastní routing. Plátno SVG se
  ořezává na skutečný obsah diagramu.
- **Grafika a editor** (0.9.0): ikony podle typu prvku (osoba, systém,
  kontejner, komponenta, databáze, deployment…), stíny; kliknutí na
  prvek v grafu zvýrazní navázané prvky a spojnice a ostatní ztlumí.
  Chyby a varování z parsování označují řádky v editoru (tečka v liště
  + podbarvení řádku), najetí ukáže bublinu s textem. Sekce podle
  složených závorek jdou sbalovat šipkami v liště editoru.
- **Rozhraní** (0.10.0): zjednodušený ribbon nahoře (skupiny Soubor /
  Pohled / Export / Aplikace), boční panel ve stylu VS Code (activity
  bar s ikonami, nastavitelná šířka tažením, strom s hover/active
  zvýrazněním) a ovládání zobrazení pevně ukotvené vpravo dole
  v diagramu, takže při scrollování nemizí.
- **Fáze 7–10** (0.11.0): CLI `push`/`pull`/`lock`/`unlock` proti
  Structurizr Workspace API (HMAC podpis, klíče přes `-id/-key/-secret`
  nebo env `STRUCTURIZR_*`), CLI `merge` (sloučení layoutu z JSON),
  MCP server `bin/mcp.js` (stdio; nástroje validate/inspect/list_views/
  export_view/find_components), statický export webu
  (`export -format staticsite -output adresář`), vestavěná témata
  (default, AWS, Azure, GCP, Kubernetes — styly podle tagů, bez
  ikonového balíčku originálu), component finder pro TS/JS
  (`!components <adresář>` uvnitř kontejneru, CLI `components <adresář>`)
  a asociace souborů `.dsl` v balení. Podpis/notarizace vyžaduje
  certifikáty vlastníka (Windows Authenticode / Apple Developer ID),
  bez nich se instalátory vydávají nepodepsané.
- **Automatické aktualizace** (od 0.2.0): aplikace po startu a každých 6 hodin
  zkontroluje nejnovější GitHub Release v `hrubymar/DSLViewer`; když je novější
  verze, ukáže banner a tlačítkem **Stáhnout a nainstalovat** stáhne instalátor
  pro danou platformu (ověří SHA-256, pokud ho GitHub uvádí) a nainstaluje:
  Windows spustí NSIS instalátor, Linux nahradí běžící AppImage a restartuje se,
  macOS otevře `.dmg` k přetažení do Aplikací. Ruční kontrola je tlačítkem
  **Aktualizace** i v menu Soubor. Release vytváří GitHub Actions workflow
  automaticky z verze v `package.json`.

Ověřeno na testovacích DSL souborech z původního repa
(107 fixture, 79 bez varování;
podrobnosti v [docs/PARITY.md](docs/PARITY.md)). To neznamená plnou
sémantickou paritu — některé konstrukty se jen přeskočí s varováním
(viz níže). Aktuální počet testů: 175.

## Ovládání a klávesové zkratky

Toolbar nahoře má vždy viditelné **Otevřít / Složka / Uložit / Export /
Nedávné / Příklad**; dokumentace a nastavení jsou v levém activity baru.
Soubor `.dsl`/`.json` i celou složku lze přetáhnout do okna. Bez otevřeného
souboru (a bez rozpracovaného draftu) se ukáže uvítací obrazovka s nedávnými
soubory a příklady. Stavový řádek dole ukazuje počty chyb/varování (klik
otevře panel problémů; klik na problém skočí na řádek, pravé tlačítko
na problému nabídne zkopírování celé chyby/varování a tlačítko
**Export CSV** v hlavičce panelu vyexportuje všechny problémy do CSV
se sloupci `severity,line,type,message,file`), pozici kurzoru,
statistiky modelu a verzi s indikátorem aktualizace.

Panel složky obsahuje u otevřeného souboru podsložky **Objekty / Vazby /
Pohledy** s křížovým zvýrazňováním; hledání v panelu filtruje soubory,
pohledy, objekty i vazby a každá sekce vykresluje nejvýš 200 položek
(zbytek přes „Zobrazit vše"). V diagramu: dvojklik na prvek skočí na jeho
definici v DSL, Ctrl+klik na identifikátor v editoru zvýrazní prvek
v diagramu, pravé tlačítko otevře kontextové menu a vpravo dole je
skrývatelná minimapa nad ovládáním zoomu.

| Zkratka | Akce |
| --- | --- |
| Ctrl+O / Ctrl+Shift+O | Otevřít soubor / složku |
| Ctrl+S / Ctrl+Shift+S | Uložit / Uložit jako |
| Ctrl+B | Boční panel |
| Ctrl+1 / Ctrl+2 / Ctrl+3 | Jen editor / split / jen diagram |
| Ctrl+F / Ctrl+H | Hledat / hledat a nahradit |
| Ctrl+Mezera | Našeptávač (klíčová slova + identifikátory prvků) |
| Ctrl+Shift+P | Paleta příkazů |
| Ctrl+, | Nastavení (vzhled, velikost písma editoru, verze) |
| Ctrl++ / Ctrl+− / Ctrl+0 | Zoom diagramu / přizpůsobit oknu |
| Alt+← / Alt+→ | Historie pohledů zpět / vpřed |
| Tab / Shift+Tab | Odsadit / předsadit výběr |

Editor zvýrazňuje aktuální řádek a párové závorky, po Enteru drží odsazení
a našeptává i automaticky při psaní identifikátoru.

## Co (zatím) neumí

- `!script` / inline skripty (v originále Groovy/JRuby/Kotlin) — přeskočí se
  s varováním; v Node by šly nahradit JS skripty, ale to je bezpečnostní
  rozhodnutí, ne jen port.
- `workspace extends` a `!include` z URL, pluginy (`!plugin`).
- Serverová část originálu: Spring Boot server/local/playground, účty,
  LDAP/SAML, Redis session, Lucene/Elasticsearch vyhledávání, S3/Azure
  úložiště, PNG/SVG přes Playwright, témata s ikonami (5 509 ikon).
  Ruční layout je přetahování prvků v diagramu (ne plný JointJS editor)
  a kroky `animation` se nepřehrávají, jen se označují odznaky.
- Přesný Structurizr JSON (export je podmnožina schématu) a přesné
  chování všech ~30 inspekčních pravidel.

Roadmapa k paritě je v [docs/ANALYSIS.md](docs/ANALYSIS.md) — orientačně
3–6 měsíců na použitelný desktop, 5–8 měsíců na plnou paritu bez serveru.

## Struktura

```
src/core/parser.js      DSL parser
src/core/workspace.js   rozlišení pohledů, inspekce, Structurizr JSON
src/core/layout.js      ELK/fallback layout + SVG renderer
src/core/autolayout.js  vlastní vrstvený (Sugiyama) layout, fallback
src/core/exporters.js   Mermaid / PlantUML / DOT / WSD / Ilograph / téma / JSON / DSL
src/core/staticsite.js  statický export webu
src/core/docs.js        !docs / !decisions import dokumentace a ADR
src/core/components.js  component finder pro TS/JS (!components)
src/core/api.js         Structurizr Workspace API klient (push/pull/lock)
src/core/json.js        import Structurizr JSON
src/core/load.js        načtení workspace ze souboru (DSL/JSON, include)
src/core/include.js     !include resolver
src/core/scan.js        skenování složky s DSL soubory
src/core/themes.js      vestavěná témata
src/core/messages.js    lokalizované zprávy jádra
src/core/text.js        escapování textu
src/main/               Electron main + preload (IPC, dialogy, menu, updater, složky)
src/renderer/           editor + diagram UI
bin/structurizr.js      CLI (validate/inspect/list/export/merge/components/push/pull/lock/unlock)
bin/mcp.js              MCP server (stdio)
examples/               getting-started.dsl, big-bank.dsl (+ big-bank/docs, decisions)
test/                   node:test testy
tools/parity.js         paritní audit proti fixture originálu
docs/ANALYSIS.md        analýza původního Java repa + roadmapa
docs/PARITY.md          výsledky paritního auditu
LICENSE                 Apache-2.0
```

Balení (electron-builder) asociuje jen příponu `.dsl` — `.json` je příliš
obecná přípona a asociace by DSLVieweru vnutila otevírání libovolných JSON
souborů; workspace JSON lze přesto otevřít ručně z aplikace i CLI.

## Licence

Apache-2.0, stejně jako originál — plný text je v souboru
[LICENSE](LICENSE) a je součástí balení aplikace. Součástí distribuce je nezměněný
elkjs 0.12.2 (Eclipse Layout Kernel) pod licencí EPL-2.0 — podrobnosti
a plný text licence jsou v [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Původní projekt:
© Simon Brown a přispěvatelé, https://github.com/structurizr/structurizr.
Tenhle přepis je odvozené dílo; změny oproti originálu jsou popsané výše
a v analýze. Název Structurizr je ochranná známka původního autora —
pro veřejné vydání by bylo potřeba vlastní jméno.

## 0.28.0

Second-audit fix batch: cyclic `!include`/extends guards, perspective blocks, deployment include expansion, expression tokenizer, JSON `environment`/scope/order fidelity, API `success:false`, layout-merge correctness, HTML-injection and folder-scan include confinement, watcher/cache invalidation on included files, cross-highlight performance, `.dsl` file association (argv/open-file/single-instance), atomic saves, update-flow hardening. 86 tests; parity 107/107 fixtures, 82 warning-free.

## 0.29.0

Third-audit fix batch (all critical/high/medium findings): DSL-export
injection and API-key redirect leak fixed, include/`!var`/deployment/ELK
DoS budgets with fast layout fallback, IPC file confinement, CLI refusing
to overwrite its input, strict JSON import validation, sequential
include/exclude, invalid SVG/XML output sanitisation, silent data-loss
fixes in JSON/DSL export, CLI/MCP/API error handling, updater truncated
download rejection, editor performance, all 15 element shapes, group
boxes, branding/terminology/animation badges in SVG, LICENSE + README in
the package, README and big-bank example brought up to date. 166 tests;
parity 107/107 fixtures, 79 warning-free (down from 82: new warnings for
previously silent constructs such as groups inside elements).

## 0.30.0

Problems panel: right-click a problem to copy the whole error/warning
(severity, line, type and message) or jump to its line, and an
**Export CSV** button in the panel header that exports all problems
(not just the filtered ones) via a save dialog. CSV is RFC 4180 with
CRLF endings, a UTF-8 BOM for Excel, formula-injection protection and
columns `severity,line,type,message,file`; the default file name is
derived from the current workspace (e.g. `workspace-problems.csv`).
175 tests; parity 107/107 fixtures, 79 warning-free.

## 0.30.1

Windows build fix: the test suite no longer fails on Windows CI
(symlink tests skip when the OS forbids creating symlinks, Unix file
mode is not asserted on Windows, source assertions tolerate CRLF
checkouts). No application behaviour changes. 175 tests.

## 0.30.2

Windows build fix, second round: drop/recents path validation judged
sensitive path components (AppData, Library, .ssh, ...) over the whole
absolute path, so on Windows everything under %TEMP% (which lives in
AppData) was rejected, including the test suite's own temp files.
Sensitive components are now judged relative to the home directory;
~/AppData and ~/.ssh stay blocked. 175 tests.

## 0.30.3

Windows build diagnostics: `npm test` now runs through
`tools/run-tests.js`, which reports failing-test details as GitHub
Actions annotations (visible via the public API when job logs need
sign-in). Atomic writes that must not follow a symlink unlink the
link before renaming, which is unreliable on Windows otherwise.
175 tests.

## 0.30.4

Test runner diagnostics now extract the exact TAP `not ok` blocks
(with assertion diagnostics) into GitHub Actions annotations instead
of the output tail. 175 tests.

## 0.30.5

Windows absolute paths in DSL directives (`!include C:\\dir\\file.dsl`,
`!docs`, `extends`, `!components`, quoted or not) now tokenize as one
path instead of `C` + `:` + rest, which previously mangled the path
and broke confinement checks on Windows. Backslashes in quoted
strings are preserved unless they form a real escape. This was the
actual Windows CI failure since 0.29.0. 176 tests.

## 0.30.6

macOS build fix: drop/recents path validation no longer taints
everything under a home that itself lives in a system location
(macOS temp homes under /private/var, Windows temp homes under
AppData); paths inside home are judged by their home-relative
components. Windows and Linux installers already built in 0.30.5.
177 tests.

## 0.30.7

macOS build fix, second round: home-relative path judging now uses
the realpath of home, so /var vs /private/var (and symlinked homes)
no longer climb out and re-enter through sensitive components.
177 tests.

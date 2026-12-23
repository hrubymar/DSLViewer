# Analýza Structurizr (Java) a návrh přepisu do Node.js / Electronu

> Zdroj: naklonované repo `~/workspace/structurizr-analysis/structurizr`, commit `415f497` („Fixes tests.“),
> verze z kořenového `pom.xml`: **6.2.4**, Java release **21**, Maven multi-module projekt.
> Licence: **Apache-2.0** (viz §8).
> Tento dokument je pouze analýza a návrh; žádná aplikace zde není implementována.

Structurizr je „models as code“ nástroj pro [C4 model](https://c4model.com): z jednoho
textového modelu (Structurizr DSL, případně Java API / JSON) generuje více diagramů
(system landscape, system context, container, component, dynamic, deployment aj.),
doplněných o dokumentaci a ADR (architecture decision records). Repo obsahuje zároveň
knihovny i kompletní serverovou aplikaci (cloud / on-premises / local / playground / CLI / MCP).

---

## 1. Rozsah a metodika počítání

Počty níže byly ověřeny čtením stromu souborů (bez `.git` a `target`): počet souborů,
počet `.java` souborů rozdělený na `src/main` / `src/test` a fyzické řádky Java kódu (LOC,
včetně prázdných řádků a komentářů). Nejde tedy o „efektivní“ LOC.

- Celkem souborů v repu (bez `.git`/`target`): **9 112**
  - z toho `.png` 5 535 (převážně ikony témat), `.svg` 2 083, `.java` **987**, `.dsl` 113,
    `.md` 102, `.json` 47, `.js` 42, `.jsp` 31, `.jspf` 26, fonty `.ttf/.woff/.woff2` po 20.
- Java celkem: **987 souborů, 103 641 LOC**
  - produkční kód: **646 souborů, 51 949 LOC**
  - testy: **341 souborů, 51 692 LOC** (tedy téměř 1 : 1 k produkčnímu kódu — důležitý
    zdroj pravdy pro parity testy při přepisu; samotné testovací `.dsl` fixture jsou cennější
    než přepisování testů 1 : 1).

### Moduly

| Modul | Souborů | Java main/test | LOC main | LOC test | Poznámka |
|---|---:|---:|---:|---:|---|
| `structurizr-core` | 175 | 108 / 61 | 14 447 | 11 568 | datový model, views, styly, dokumentace, validace |
| `structurizr-dsl` | 436 | 168 / 83 | 11 689 | 13 731 | parser DSL; 107 testovacích `.dsl`, 47 `.md` (ADR/docs fixture) |
| `structurizr-application` | 2 520 | 178 / 63 | 11 991 | 9 874 | Spring Boot server + CLI + web UI; 2 079 `.svg`, 41 `.js`, 31 `.jsp` + 26 `.jspf` |
| `structurizr-export` | 58 | 32 / 14 | 5 081 | 9 275 | PlantUML/C4, Mermaid, DOT, WebSequenceDiagrams, Ilograph |
| `structurizr-client` | 75 | 31 / 19 | 2 312 | 1 584 | Workspace/Admin API klient, JSON IO, šifrování |
| `structurizr-component` | 101 | 47 / 52 | 2 154 | 1 536 | objevování komponent v Java kódu (BCEL + JavaParser) |
| `structurizr-inspection` | 87 | 52 / 32 | 1 797 | 1 763 | lint/inspekce workspace |
| `structurizr-import` | 97 | 18 / 14 | 1 646 | 1 567 | import diagramů/dokumentace/ADR/obrázků; 36 `.md` |
| `structurizr-autolayout` | 15 | 7 / 3 | 757 | 794 | Graphviz wrapper |
| `structurizr-annotation` | 7 | 5 / 0 | 75 | 0 | anotace pro component finder |
| `structurizr-json` | 2 | 0 / 0 | 0 | 0 | OpenAPI 3.0 popis Workspace API (`structurizr.yaml`, verze schématu 6.1.0) |
| `structurizr-themes` | 5 526 | 0 / 0 | 0 | 0 | 16 témat (`theme.json`), 5 509 PNG ikon (AWS/Azure/GCP/Kubernetes aj.) |

Závislosti mezi moduly (z `pom.xml`):

```text
core ──< client ──< import
  │        │  └────< export ──< autolayout (i client)
  │        └───────< dsl (i import, export, component)
  ├────< component (i annotation)
  └────< inspection (i dsl)
application ──> dsl, inspection (a tranzitivně vše ostatní)
```

Praktický důsledek pro přepis: **core + dsl + export + inspection + client** tvoří
přenositelné jádro (~35 tis. LOC main). `application` je samostatný produkt (server),
`component` je Java-specifický a `themes` jsou data, ne kód.

---

## 2. Co jednotlivé moduly dělají

### 2.1 `structurizr-core` — datový model a views

Balíčky: `com.structurizr` (5 tříd), `configuration` (5), `documentation` (7),
`model` (31), `util` (8), `validation` (6), `view` (46). Téměř bez závislostí
(jen Jackson annotations, jsr305, commons-logging) — ideální první cíl přepisu.

Klíčové třídy: `Workspace`, `AbstractWorkspace`, `Model`, `ModelItem`, `Element`,
`Person`, `SoftwareSystem`, `Container`, `Component`, `CustomElement`,
`DeploymentNode`, `InfrastructureNode`, `ContainerInstance`, `SoftwareSystemInstance`,
`Relationship`, `ViewSet`, jednotlivé `*View`, `Styles`, `ElementStyle`,
`RelationshipStyle`, `Theme`, `Documentation`, `Section`, `Decision`, `Configuration`,
`WorkspaceConfiguration`, `Terminology`, implied-relationship strategie, validátory
scope (`WorkspaceScopeValidator` a implementace), `IdGenerator`
(`SequentialIntegerIdGeneratorStrategy`).

### 2.2 `structurizr-dsl` — parser Structurizr DSL

168 tříd v jediném balíčku `com.structurizr.dsl`: ručně psaný rekurzivní parser
žádný parser generátor), postavený na kontextech (`*DslContext`) a parserech
(`*Parser`) pro každý konstrukt, `Tokenizer`/`Tokens`, `StructurizrDslTokens`,
`IdentifiersRegister`, `StructurizrDslExpressions`. Vstupní bod:
`StructurizrDslParser` (parse ze String/File/Reader → `Workspace`),
chyby přes `StructurizrDslParserException` s číslem řádku.
Umí navíc: `!include` souborů/URL, `!docs`/`!adrs`, `!plugin` (Java třída přes
`StructurizrDslPlugin`), `!script` (Groovy/JRuby/Kotlin přes JSR-223),
`!components` (component finder), workspace extension (`extends`), archetypy,
konstanty/proměnné, hierarchické i ploché identifikátory.
Závislosti: client, import, export, component + Groovy/JRuby/Kotlin scripting.

### 2.3 `structurizr-export` — export diagramů

Rozhraní `Exporter` → `DiagramExporter` (diagram po diagramu) a `WorkspaceExporter`
(celý workspace). Formáty viz §5. Společná infrastruktura: `AbstractDiagramExporter`,
`AbstractExporter`, `IndentingWriter`, `Diagram`, `Legend`, light/dark `ColorScheme`,
načítání témat přes client (`ThemeUtils`).

### 2.4 `structurizr-import` — import do workspace

- Diagramy jako obrázky/definice: `PlantUMLImporter`, `MermaidImporter`,
  `KrokiImporter` (+ encodery `PlantUMLEncoder`, `MermaidEncoder`, `KrokiEncoder`)
  — typicky pro image views a dokumentaci.
- Dokumentace: `DefaultDocumentationImporter`, `RecursiveDefaultDocumentationImporter`
  (Markdown/AsciiDoc ze souborového systému do sekcí).
- ADR: `AdrToolsDecisionImporter`, `Log4brainsDecisionImporter`,
  `MadrDecisionImporter` (společný `AbstractDecisionImporter`).
- Obrázky: `DefaultImageImporter` (base64 / data URI, `FormatFinder`).

### 2.5 `structurizr-inspection` — lint workspace

`DefaultInspector` spouští sadu inspekcí (`Inspection` → `Violation` se `Severity`,
strategie závažnosti `FixedSeverityStrategy` / `PropertyBasedSeverityStrategy`).
~30 konkrétních pravidel, např. `EmptyModelInspection`, `EmptyViewInspection`,
`DisconnectedElementInspection`, `ElementNotIncludedInAnyViewsInspection`,
`*DescriptionInspection` / `*TechnologyInspection` pro person/system/container/
component/deployment/infrastructure/relationship, `GeneratedKeyInspection`,
`ManualLayoutInspection`, `WorkspaceScopeInspection`, `WorkspaceToolingInspection`,
`SoftwareSystemDocumentationInspection`, `SoftwareSystemDecisionsInspection`,
`EmbeddedViewMissingInspection`, `MultipleSoftwareSystemsDetailedInspection` apod.
Balíčky: `inspection` (8), `documentation` (3), `model` (28), `view` (10), `workspace` (3).

### 2.6 `structurizr-client` — API klient a JSON (de)serializace

- `WorkspaceApiClient` / `AdminApiClient` (`AbstractApiClient`): GET/PUT workspace,
  větve (`WorkspaceBranches`), uživatelé, zámky, archivace staženého workspace,
  merge layoutu z remote, HMAC/autentizace API klíčem.
- JSON IO: `JsonReader`/`JsonWriter` (Jackson databind), `EncryptedJsonReader/Writer`,
  šifrování `AesEncryptionStrategy` (`EncryptionStrategy`, `EncryptedWorkspace`),
  `Md5Digest` pro kontrolní součty.
- HTTP: Apache HttpClient 5 (`com.structurizr.http.HttpClient` s allow-listem URL —
  důležité pro načítání témat/`!include` z URL).
- `WorkspaceUtils`, `ThemeUtils` (sloučení stylů z témat do workspace).

JSON formát workspace je **kanonický ukládací formát** celého systému; jeho schéma
popisuje `structurizr-json/structurizr.yaml`. Kompatibilita JSON je pro přepis
důležitější než interní API.

### 2.7 `structurizr-component` + `structurizr-annotation`

Objevování C4 komponent v **Java** codebase: čtení `.class` přes Apache BCEL
a zdrojáků přes JavaParser (symbol solver). Strategie: matchery
(`AnnotationTypeMatcher`, `ExtendsTypeMatcher`, `ImplementsTypeMatcher`,
`NameSuffixTypeMatcher`, `RegexTypeMatcher`), filtry, naming/description/url
strategie, supporting types, `ComponentFinderBuilder`. Anotace
`@Component`, `@Tag/@Tags`, `@Property/@Properties`. V DSL dostupné přes `!components`.
Pro Node/Electron je tohle nejvíc „cizí“ modul — viz mapování v §7.

### 2.8 `structurizr-autolayout`

Wrapper nad externím Graphvizem: view → DOT (`DOTExporter`) → spuštění `dot -Tsvg`
→ parsování SVG (`SVGReader`) → zpětné zapsání x/y pozic prvků, vrcholů vztahů
a velikosti papíru do view. Vyžaduje nainstalovaný Graphviz. V DSL/aplikaci se
auto-layout typicky řeší až při renderování (dagre v prohlížeči), tenhle modul je
pro dávkové zpracování mimo UI.

### 2.9 `structurizr-application` — server, local, playground, CLI, MCP

Spring Boot aplikace (178 main tříd, ~12 tis. LOC Java + web UI). Režimy/příkazy
(`com.structurizr.command`, 29 tříd): `local`, `server`, `playground`, `export`,
`validate`, `inspect`, `list`, `merge`, `generate` (system landscape), `push`,
`pull`, `create`, `delete`, `branches`, `lock`, `unlock`, `regenerate-apikey`,
`version`, `mcp`. Další části:

- `server/component/workspace` (21 tříd): úložiště workspace — souborový systém
  (single/multiple), větve, metadata cache, zámky; adaptéry pro S3/Azure Blob
  (podle závislostí, viz §6).
- `server/component/search` (12): fulltext — Lucene / Elasticsearch / NoOp adaptéry.
- `server/web/**` (~64 tříd): Spring MVC controllery (workspace, diagramy,
  dokumentace, rozhodnutí, DSL editor, embed, search, home, admin, API),
  JSP šablony (31 JSP + 26 fragmentů), bezpečnost (form login, LDAP, SAML2,
  API klíče), session v Redisu.
- `mcp` (15 tříd): MCP server (Spring AI) — nástroje pro čtení/zápis workspace,
  exporty (Mermaid/PlantUML), DSL, verze.
- `playground` (9 tříd): veřejný playground režim.
- Statické UI: vlastní JS — `structurizr-diagram.js` (~329 kB, renderování diagramů
  nad JointJS), `structurizr-workspace.js` (~44 kB), `structurizr-ui.js` (~31 kB),
  `structurizr-tooltip.js`, `structurizr-content.js`, Ace editor s vlastním módem
  `mode-structurizr.js`, vendored knihovny: JointJS Core 4.1.3, dagre, graphlib,
  D3, jQuery, Bootstrap 5, markdown-it, Asciidoctor, KaTeX, highlight.js, CryptoJS,
  gifshot. Ikony témat se servírují jako SVG (2 079 souborů).
- Export PNG/SVG přes Playwright (`PlaywrightExporterImpl`, headless Chromium
  nad statickým exportem), `StaticSiteExporter` (statický web z workspace).

Důležité: **diagramové renderování už dnes běží v JavaScriptu v prohlížeči.**
Pro Electron je to největší zrychlovač — a zároveň největší licenční/údržbová otázka
(JointJS Core je MPL-2.0, viz §8).

### 2.10 `structurizr-themes` a `structurizr-json`

Data, ne kód: 16 témat (mj. default, AWS/Azure/GCP/Kubernetes s ikonami) jako
`theme.json` + PNG ikony; OpenAPI popis Workspace API. V přepisu se přebírají jako
asset balíčky (s atribucí), případně se ikony převedou na SVG sadu.

---

## 3. Datový model (core)

### 3.1 Workspace

`Workspace extends AbstractWorkspace`: `id`, `name`, `description`, `model`,
`views` (`ViewSet`), `documentation`, `configuration` (scope, viditelnost, uživatelé/role,
terminologie), `properties`, `lastModifiedDate`/`lastModifiedUser` apod.
Metody `hydrate()` (dopočítání odkazů po deserializaci), `trim()`, `isEmpty()`.

### 3.2 Prvky modelu (C4)

Hierarchie (zjednodušeně):

```text
ModelItem (id, tags, url, properties, perspectives)
└── Element (model, name, description, relationships)
    ├── Person
    ├── CustomElement (metadata)
    └── GroupableElement (group)
        ├── StaticStructureElement
        │   ├── SoftwareSystem ──< Container ──< Component
        │   │                      (parent, technology) (parent, technology)
        │   └── (Container/Component mají technology)
        └── DeploymentElement (parent: DeploymentNode)
            ├── DeploymentNode (technology, instances, health checks, děti)
            ├── InfrastructureNode (technology)
            └── StaticStructureElementInstance (instanceId)
                ├── ContainerInstance (containerId)
                └── SoftwareSystemInstance (softwareSystemId)
```

- `Model`: množiny `elements`, `relationships`, `people`, `softwareSystems`,
  `deploymentNodes`, `customElements` + indexy podle ID, `properties`,
  `IdGenerator`, `ImpliedRelationshipsStrategy`.
- Každý prvek má kanonický název (`CanonicalNameGenerator`), tagy (včetně
  výchozích, např. `Element`, `Person`, `Software System`, `Container`,
  `Component`, `Deployment Node`…), URL, properties a perspektivy
  (`Perspective`: name/description/value/url).
- `Enterprise` (jméno) je zastaralý/legacy koncept nahrazený skupinami (`group`).
- Deployment: prostředí není samostatná třída modelu — kořenové `DeploymentNode`
  nesou tag prostředí; DSL `deploymentEnvironment` je syntaktický cukr.
  `HttpHealthCheck` (name/url/interval/timeout) visí na deployment prvcích.
- `Location` (Internal/External/Unspecified) u person/software system.

### 3.3 Vztahy

`Relationship extends ModelItem`: `sourceId`/`destinationId` (+ hydratované
`source`/`destination`), `description`, `technology`, `interactionStyle`
(Synchronous/Asynchronous), `linkedRelationshipId` (odkaz na původní vztah
u instancí/implied vztahů), tagy/properties/perspektivy jako u prvků.
Implied relationships: z vztahu mezi komponentami se odvozují vztahy mezi
jejich containery/systémy podle strategie
(`DefaultImpliedRelationshipsStrategy`,
`CreateImpliedRelationshipsUnlessAnyRelationshipExistsStrategy`,
`CreateImpliedRelationshipsUnlessSameRelationshipExistsStrategy`).

### 3.4 Views

`ViewSet` drží kolekce podle typu + `Configuration` (styly, témata, branding,
terminologie, metadata symbols, výchozí view). Typy view:

| View | Účel / scope |
|---|---|
| `CustomView` | libovolné prvky (i custom elements) |
| `SystemLandscapeView` | všechny systémy a lidé |
| `SystemContextView` | jeden software system + okolí |
| `ContainerView` | containery jednoho systému |
| `ComponentView` | komponenty jednoho containeru |
| `DynamicView` | sekvenční/kolaborační diagram (číslované kroky, paralelní sekvence) |
| `DeploymentView` | deployment nody + instance pro prostředí (volitelně jeden systém) |
| `FilteredView` | odvozený view filtrem tagů (Include/Exclude) nad jiným view |
| `ImageView` | vložený obrázek (PlantUML/Mermaid/Kroki/URL) s volitelným light/dark |

Společné: `View` (key, generatedKey, order, title, description, properties),
`ModelView` (softwareSystemId), `StaticView` (elementViews, relationshipViews,
animations, automaticLayout, paperSize, dimensions, legend…). `ElementView`:
x/y pozice; `RelationshipView`: vertices, routing, position, order (pro dynamic).
`AutomaticLayout`: rankDirection (TB/BT/LR/RL), rankSeparation, nodeSeparation,
vertices. `Animation`/`AnimatedView`: kroky zvýrazňování prvků.
Styly: `ElementStyle` (shape, background, color, stroke, strokeWidth, border,
opacity, fontSize, width/height, icon, iconPosition, metadata, description)
a `RelationshipStyle` (thickness, color, dashed/lineStyle, routing, jump,
opacity, fontSize, width, position, metadata, description), vždy vázané na tag
a volitelně `ColorScheme` (Light/Dark). `Shape`: Box, RoundedBox, Circle,
Ellipse, Hexagon, Cylinder, Pipe, Person, Robot, Folder, WebBrowser, MobileDevice
(portrait/landscape), Component apod.

### 3.5 Dokumentace a rozhodnutí

`Documentation`: `sections` (`Section`: order, title, content, format
Markdown/AsciiDoc), `decisions` (`Decision`: id, date, status, title, content,
format), `images` (`Image`: name, content/data URI). Dokumentace existuje na
úrovni workspace i jednotlivých prvků (`Documentable`).

---

## 4. DSL — hlavní konstrukty

DSL je řádkově orientované, bloky v `{}`, řetězce v uvozovkách, komentáře
`#`, `//`, `/* … */`. Ukázka: `structurizr-dsl/src/test/resources/dsl/big-bank-plc.dsl`.

```text
workspace "Název" "Popis" {
    !identifiers hierarchical
    !impliedRelationships true
    model {
        customer = person "Customer" "Popis" "Tag"
        system = softwareSystem "System" {
            web = container "Web" "Popis" "JavaScript" "Web Browser"
            api = container "API" {
                ctrl = component "Controller" "Popis" "Spring MVC"
            }
            db = container "Database" "" "PostgreSQL" "Database"
        }
        customer -> web "Používá" "HTTPS"
        web -> api "Volá" "JSON/HTTPS"
        deploymentEnvironment "Live" {
            deploymentNode "Server" "" "Ubuntu" {
                containerInstance api
                infrastructureNode "Load Balancer" "" "HAProxy"
            }
        }
    }
    views {
        systemContext system "Context" { include *; autoLayout lr }
        container system "Containers" { include * }
        dynamic system "Flow" { customer -> web "Otevře"; web -> api "Volá" }
        deployment system "Live" "Deployment" { include * }
        styles {
            element "Database" { shape cylinder; background #438dd5; color #ffffff }
            relationship "Async" { dashed true }
        }
        theme default
    }
    configuration { scope softwaresystem; visibility private }
}
```

Hlavní konstrukty podle parserů/tokenů:

- **Workspace**: `workspace [extends <url/soubor>]`, `name`, `description`,
  `!docs`, `!adrs`/`decisions`, `configuration` (`scope`, `visibility`,
  `users { user role }`, `terminology`, `metadataSymbols`).
- **Model**: `person`, `softwareSystem`, `container`, `component`,
  `customElement`, `group`, `enterprise` (legacy), `deploymentEnvironment`,
  `deploymentGroup`, `deploymentNode`, `infrastructureNode`,
  `containerInstance`, `softwareSystemInstance`, `instanceOf`,
  vztahy `a -> b "popis" "technologie" "tagy"`, archetypové vztahy `--archetyp->`,
  zákaz vztahu (`!ref`/no-relationship konstrukty v rozšířeních), vlastnosti prvku:
  `description`, `technology`, `tags`, `url`, `properties {}`, `perspectives {}`,
  `healthCheck`, `metadata` (custom element).
- **Archetypy**: `archetypes { x = person { … } }` a jejich použití/rozšiřování
  pro prvky i vztahy (výchozí hodnoty, tagy, technologie).
- **Direktivy**: `!identifiers flat|hierarchical`, `!impliedRelationships`,
  `!constant`/`!const`/`!var` (+ substituce `${…}`), `!include <soubor|URL|adresář>`,
  `!docs`, `!adrs`, `!plugin <fqcn>`, `!script groovy|ruby|kotlin|javascript …`
  (inline i externí), `!components` (component finder), `!ref`/`!extend`
  (rozšiřování prvků z nadřazeného workspace).
- **Výrazy** (v `include`/`exclude` a hledání): `*`, identifikátor,
  `element.type==…`, `element.tag==…`, `element.parent==…`,
  `relationship.source==…` apod. (`StructurizrDslExpressions`,
  `!findElement(s)`/`!findRelationship(s)` v blocích pro bulk operace).
- **Views**: `custom`, `systemLandscape`, `systemContext`, `container`,
  `component`, `dynamic`, `deployment`, `filtered`, `image`
  (`plantuml`/`mermaid`/`kroki`/`image` zdroj), uvnitř `include`, `exclude`,
  `animation { … }`, `autoLayout [tb|bt|lr|rl] [rankSep] [nodeSep]`,
  `title`, `description`, `default`, `properties`.
- **Styly/témata**: `styles { element "Tag" { shape/background/color/stroke/… }
  relationship "Tag" { thickness/color/dashed/routing/… }
  light { … } dark { … } }`, `theme`/`themes <url|název>`.

Parser je tolerantní k pořadí pozičních argumentů podle typu prvku
(název, popis, technologie, tagy) a k blokům s pojmenovanými vlastnostmi;
tohle je při přepisu největší zdroj jemných nekompatibilit — proto parity testy
nad původními `.dsl` fixture a porovnání výsledného JSON.

---

## 5. Exportní formáty

Z `structurizr-export` (knihovna) a `ExportCommand` (CLI/aplikace):

| Formát | Třída / klíč | Rozsah |
|---|---|---|
| PlantUML (Structurizr styl) | `StructurizrPlantUMLExporter`, `plantuml[/structurizr][-light\|-dark]` | všechny model views + legenda, rámce animací |
| C4-PlantUML | `C4PlantUMLExporter`, `plantuml/c4plantuml[-light\|-dark]` | C4 makra |
| Mermaid | `MermaidDiagramExporter`, `mermaid` | flowchart + sequence pro dynamic |
| DOT (Graphviz) | `DOTExporter` (jen knihovna, ne v CLI mapě) | views vč. clusterů |
| WebSequenceDiagrams | `WebSequenceDiagramsExporter`, `websequencediagrams` | jen dynamic views |
| Ilograph | `IlographExporter` (jen knihovna) | celý workspace jako YAML |
| Workspace JSON | `JsonWorkspaceExporter`, `json` | kanonický formát |
| Téma JSON | `JsonWorkspaceThemeExporter`, `theme` | styly jako téma |
| Statický web | `StaticSiteExporter`, `static` | HTML/JS prohlížeč workspace |
| PNG / SVG | `PlaywrightExporterImpl`, `png`/`svg` | render přes headless Chromium, light/dark, animace |
| Vlastní | `fqcn` | libovolná Java třída implementující `Exporter` (reflexe) |

Diagram exportery vrací `Diagram` (key, definition, fileExtension, legend, frames);
CLI zapisuje soubory `<workspaceId>-<viewKey>.<ext>` (+ `-key` legenda, číslované rámce).

---

## 6. Závislosti (podle `pom.xml`)

- **Core**: prakticky žádné (Jackson annotations 2.22, jsr305, commons-logging).
- **Client**: Jackson databind 2.22.3, Apache HttpClient5 5.6.4, JAXB API.
- **Component**: BCEL 6.12.0, JavaParser symbol solver 3.28.2.
- **DSL**: Groovy JSR-223 3.0.25, JRuby 9.4.12.0 (v aplikaci 10.0.2.0),
  Kotlin scripting JSR-223 2.3.21.
- **Application**: Spring Boot 4.1.2 (WebMVC, Security, LDAP, SAML2 SP,
  Session Data Redis, Spring AI MCP server 2.0.2), Tomcat + Jasper/JSTL (JSP),
  Lucene 10.5.1 (core + queryparser), Elasticsearch REST client 7.17.29,
  Redis: Jedis 7.5.3 + Redisson 4.7.0, Ehcache 3.12.0 + JCache,
  AWS SDK S3/STS 2.54.7, Azure Storage Blob 12.35.1, Bouncy Castle 1.86,
  Guava 33.7.2, commons-cli 1.11.0, HttpClient5, Playwright 1.62.0,
  Groovy/Kotlin/JRuby scripting, Testcontainers (testy).
- **Testy**: JUnit 5 (BOM 5.11.0, aplikace 5.14.4).

---

## 7. Mapování na Node.js / Electron

Doporučený tvar: **TypeScript monorepo** (npm/pnpm workspaces), čisté knihovní
balíčky bez Electron závislostí + Electron shell + volitelně CLI a server.
Datový model jako plain objekty + funkce (ne třídní hierarchie 1 : 1), JSON formát
workspace zachovat bajtově kompatibilní co do struktury (pořadí klíčů řešit
deterministickým serializérem).

| Java modul / část | Node/Electron návrh |
|---|---|
| `core` model+views | balíček `@structurizr/core` v TS: typy `Workspace/Model/Element/Relationship/View…`, tovární funkce, implied relationships, validace scope, canonical names, ID generátor. Žádné runtime závislosti. |
| `core` styly/témata | stejný balíček; témata jako JSON assety, sloučení stylů čistá funkce. |
| `client` JSON IO | `JSON.parse/stringify` + vlastní (de)serializér se zachováním neznámých polí; validace schématu (zod/ajv) volitelně. Šifrování: Node `crypto` AES (kompatibilita s `AesEncryptionStrategy` ověřit test vektory). |
| `client` API | `fetch` (Node 20+/Electron) místo HttpClient5; HMAC podpis dle původního klienta; allow-list URL pro témata/include. |
| `dsl` parser | ručně psaný lexer + rekurzivní parser v TS (stejná architektura kontextů), nebo Peggy/Chevrotain. Ruční přepis lépe drží chybové hlášky a řádky. `!include` přes `fs`/`fetch`, `!docs`/`!adrs` přes import balíček. |
| `dsl` scripting | `!script javascript` nativně (sandbox `node:vm` / worker, bez přístupu k fs ve výchozím stavu); Groovy/JRuby/Kotlin **nepodporovat** v Electronu (případně později přes externí proces/JVM bridge). Pluginy: JS/TS moduly místo FQCN. |
| `export` | čisté TS string buildery (PlantUML×2, Mermaid, DOT, WSD, Ilograph YAML přes `yaml` balíček, JSON/theme). Snadný, dobře testovatelný přepis. |
| `import` | `fs` + Markdown/AsciiDoc parsování (markdown-it / asciidoctor.js), ADR formáty vlastními parsery, PlantUML/Mermaid/Kroki encodery (deflate přes `zlib`, base64). |
| `inspection` | čisté TS funkce nad modelem; severity strategie jako konfigurace. |
| `autolayout` | v UI dagre (už se používá) / ELK.js; dávkově volitelně externí Graphviz (`dot` v PATH) nebo `@hpcc-js/wasm-graphviz`. SVG parsování přes DOM/`linkedom`. |
| `component` | Java analýza v Node nedává smysl 1 : 1. Návrh: nový „component finder“ pro TS/JS (ts-morph / TypeScript compiler API) a volitelně Java přes externí nástroj; anotace → dekorátory/JSDoc. Samostatná fáze, ne blokující. |
| `annotation` | odpadá (TS dekorátory/JSDoc konvence). |
| `application` server | pro Electron **neportovat** Spring/JSP/Redis/Lucene/SAML. Desktop = lokální soubory (`.dsl`/`.json`), sledování změn (`chokidar`/fs.watch), recent files, nastavení v `app.getPath('userData')`. |
| `application` web UI | renderer v TS (framework dle volby; i vanilla + web components stačí), editor Monaco nebo CodeMirror 6 s DSL gramatikou (místo Ace), diagram renderer: převzít/přepsat `structurizr-diagram.js` nad JointJS, nebo vlastní SVG renderer + dagre/ELK. Vlastní renderer = nejvíc práce, ale plná kontrola a žádná MPL závislost. |
| `application` CLI | Node CLI (`commander`/`citty`) se stejnými příkazy: export/validate/inspect/list/merge/generate/push/pull… Sdílí balíčky s Electronem (main process). |
| PNG/SVG export | Electron `webContents.capturePage` / printToPDF, nebo Playwright; SVG přímo z rendereru. |
| Search (Lucene/ES) | lokálně stačí index v paměti / SQLite FTS5 (`better-sqlite3`) / FlexSearch. |
| Úložiště S3/Azure, Redis session, LDAP/SAML | mimo desktop rozsah; pokud později server: Fastify/Nest + S3/Azure SDK + Redis, OIDC místo SAML/LDAP. |
| MCP server | `@modelcontextprotocol/sdk` v Node — přirozený fit, sdílí core/dsl/export. |
| `themes` | asset balíček (JSON + ikony), lazy-load ikon, případně převod PNG→SVG. |

Bezpečnost Electronu: `contextIsolation: true`, `nodeIntegration: false`,
preload s úzkým IPC API, CSP, zákaz remote modulu; `!include` z URL a témata
z URL jen s allow-listem a potvrzením uživatele; skripty z DSL nikdy nespouštět
bez explicitního opt-in (v původní aplikaci je to vědomá funkce pro důvěryhodné
workspace — v desktopu otevírá cizí `.dsl` = potenciálně cizí kód).

---

## 8. Licenční poznámka (Apache-2.0)

- Repo je pod **Apache License 2.0** (`LICENSE`, deklarováno i v `pom.xml`).
  Přepis odvozený z tohoto kódu lze používat, upravovat i šířit (včetně komerčně),
  za podmínek: přiložit kopii licence, zachovat copyright/atribuční upozornění,
  **označit změněné soubory**, a pokud existuje `NOTICE` soubor, přenést jeho obsah.
  Apache-2.0 obsahuje patent grant a výslovně **neuděluje práva k ochranným známkám**
  — název/logo „Structurizr“ proto pro vlastní produkt nepoužívat jako vlastní značku
  (popisná zmínka „kompatibilní se Structurizr DSL/JSON“ je jiná věc; právní posouzení
  není součástí této analýzy).
- Pozor na **další licence v repu**: vendored JS knihovny v `application`
  (JointJS Core MPL-2.0, Ace BSD, D3 BSD, jQuery MIT, Bootstrap MIT,
  markdown-it MIT, Asciidoctor MIT, KaTeX MIT, highlight.js BSD, CryptoJS MIT,
  dagre/graphlib MIT, gifshot MIT), ikony v `themes` mohou mít vlastní podmínky
  poskytovatelů (AWS/Azure/GCP/Kubernetes icon guidelines) a fonty vlastní licence.
  Při přebírání assetů/kódu je nutné projít licence po složkách, ne jen kořenovou.
- Čistý přepis „podle chování“ (clean-room) licenční povinnosti neodstraňuje
  automaticky, pokud vychází z tohoto kódu/dokumentace; bezpečná cesta je
  Apache-2.0 atribuci zachovat a vést seznam převzatých částí.

---

## 9. Parity roadmapa (fáze a odhad náročnosti)

Odhad pro jednoho zkušeného vývojáře, TypeScript, bez serverové části.
„Parity“ = stejné chování na původních fixture, ne stejná interní API.

| Fáze | Obsah | Odhad | Riziko / poznámka |
|---|---|---:|---|
| 0. Základ | monorepo, TS, test runner (Vitest), převzetí `.dsl`/JSON fixture jako golden testy, CI | 2–4 dny | nízké |
| 1. Core + JSON | datový model, views, styly, dokumentace, implied relationships, validace, JSON round-trip kompatibilita | 1–2 týdny | střední: skrytá pravidla v `hydrate/trim`, pořadí a defaulty v JSON |
| 2. DSL parser | lexer/parser, archetypy, identifikátory, výrazy, `!include`, konstanty, views/styles/configuration; chybové hlášky s řádky | 2–4 týdny | **vysoké**: největší plocha jemných nekompatibilit; řídit se 107 fixture + chybovými testy |
| 3. Exporty | PlantUML×2, Mermaid, DOT, WSD, Ilograph, JSON/theme | 1–2 týdny | nízké–střední; golden soubory z původních testů (export testy mají 9 275 LOC) |
| 4. Import + inspection | docs/ADR/obrázky, PlantUML/Mermaid/Kroki image views; ~30 inspekcí | 1–2 týdny | nízké |
| 5. Electron MVP | otevření/uložení `.dsl`+`.json`, editor (Monaco/CM6 + DSL zvýraznění), náhled diagramů (dagre/ELK + SVG), přepínání views, light/dark, auto-reload při změně souboru, export dialog | 3–6 týdnů | **vysoké**: kvalita layoutu a renderování (hrany, routing, legenda, animace) je „produkt“ sám o sobě |
| 6. Diagram editor | ruční layout (drag, vertices), ukládání pozic do JSON, merge layoutu, filtered/dynamic/image views v UI, dokumentace/ADR prohlížeč, vyhledávání | 3–6 týdnů | vysoké |
| 7. CLI + API klient + MCP | příkazy export/validate/inspect/list/merge/generate, push/pull/lock/větve, šifrovaný workspace, MCP nástroje | 1–3 týdny | střední (HMAC, šifrování, merge sémantika) |
| 8. PNG/SVG/statický export, témata | render do obrázků, static site, balení 16 témat + ikony | 1–2 týdny | střední (fonty, ikony, licence) |
| 9. Component finder pro TS/JS | objevování komponent z TS kódu, DSL `!components` | 2–4 týdny | střední; Java varianta vědomě mimo rozsah |
| 10. Balení a vydání | electron-builder (Win/macOS/Linux), autoupdate, podpis/notarizace, asociace souborů | 1–2 týdny + průběžně | střední |

Celkem orientačně **3–6 měsíců** na použitelný desktop nástroj s paritou
jádra (fáze 0–5 ≈ 2–3 měsíce), plná parita včetně editoru a CLI spíš
**5–8 měsíců**. Serverová parita (multi-user, SAML/LDAP, Redis, Lucene/ES,
S3/Azure, sdílení/embed) je samostatný projekt řádu dalších měsíců a pro
Electron nedává smysl ji portovat 1 : 1.

Doporučené pořadí hodnoty: fáze 1–3 odemknou CLI a testovatelnost bez UI;
fáze 5 rozhoduje, zda je výsledek použitelný jako náhrada „local“ režimu.
Nejdřív tedy golden testy nad fixture, teprve potom UI.

---

## 10. Závěr

- Přepis je reálný: přenositelné jádro má ~35 tis. LOC Java a téměř žádnou
  exotickou závislost; nejtěžší jsou DSL parser a diagramový renderer/layout.
- Největší aktivum repa pro přepis nejsou třídy, ale **testy a fixture**
  (341 testovacích souborů, 107 DSL ukázek) a **JSON formát** — ty definují paritu.
- `application` neportovat jako celek: z ní převzít chování (local/playground/CLI/MCP)
  a případně diagramový JS, ne Spring/JSP infrastrukturu.
- Licence Apache-2.0 přepis umožňuje; hlídat atribuci, označení změn,
  ochranné známky a licence vendored JS/ikon/fontů.


---

## 10. Postup přepisu (průběžně aktualizováno)

- **0.1.0–0.4.0**: funkční jádro (parser, renderer, exporty, CLI, Electron UI),
  automatické aktualizace z GitHub Releases, zoom ovládání v diagramu,
  načtení celé složky se stromem souborů/pohledů, nastavení (téma
  světlý/tmavý/podle systému + záložka Verze), `!include` souborů i adresářů
  s postupným vyhodnocováním `!var`.
- **0.5.0 — fáze 1–3, první paritní přírůstek**:
  - Fáze 1 (Core + JSON): import Structurizr JSON (`src/core/json.js`),
    bohatší JSON export (scope id pohledů, animace, filtered/image/custom
    pohledy, custom elements, dokumentace) a round-trip test; `.json`
    workspace se otevírá v aplikaci, CLI i stromu složky (`workspace.json`).
    Ověřeno na upstream `big-bank-plc.json`: 51 prvků, 42 vztahů, 8 pohledů,
    round-trip beze ztrát v počtech.
  - Fáze 2 (DSL parser): default archetypy prvků i vztahů, `!element`
    (znovuotevření prvku i deployment environment), `!elements` výraz
    `element.parent==…` s hierarchickými identifikátory, lokální
    `workspace extends <soubor.dsl|.json>`. Všech 107 upstream `.dsl`
    fixture se parsuje bez pádu; zbývající varování jsou hlavně vědomě
    neportované `!script`/`!docs`/`!decisions`/`!plugin` a extends z URL.
  - Fáze 3 (Exporty): WebSequenceDiagrams (dynamic pohledy), Ilograph YAML,
    téma JSON, legenda v PlantUML exportu; nové formáty i v UI a CLI.
- **0.6.0 — fáze 4–5, první paritní přírůstek**:
  - Fáze 4 (Import + inspection): `!docs <adresář>` a
    `!decisions <adresář>` / `!adrs` importují Markdown dokumentaci a ADR
    (pořadí a názvy ze souborů, status a datum rozhodnutí), včetně
    dokumentace u prvku; prohlížeč dokumentace v UI. Inspekce rozšířena
    o pravidla z `structurizr-inspection` (prázdný model/pohledy/pohled,
    prvek mimo pohledy, prázdný deployment node, generované klíče,
    technologie vztahů a deployment prvků, více systémů s detailními
    pohledy, metadata stylů, workspace scope).
  - Fáze 5 (Electron MVP): editor se zvýrazněním syntaxe DSL (klíčová
    slova, řetězce, direktivy, šipky, komentáře; světlé i tmavé téma),
    auto-reload otevřeného souboru při změně na disku (s ochranou
    neuložených úprav), nedávné soubory.
- **0.7.0 — fáze 6, první přírůstek + panel**: boční panel souborů jde
  skrýt i znovu zobrazit (tlačítko Panel, Ctrl+B, menu Zobrazení; zavření
  už nezahazuje otevřenou složku), strom je sbalitelný po adresářích
  i souborech (▸/▾, rozbalit/sbalit vše, stav se pamatuje). Ruční layout:
  prvky v diagramu jdou přetahovat myší, pozice se ukládá per soubor
  a pohled a přežije restart, „Reset layoutu“ vrátí automatické
  rozmístění; export SVG/PNG ruční pozice respektuje. Chybí zatím
  ukládání pozic do Structurizr JSON (x/y u prvků pohledu) a editace
  hran.
- **0.8.0 — autolayout podle originálu**: upstream sám nelayoutuje —
  `DOTExporter` zapíše Graphviz DOT (compound=true, splines=polyline,
  rankdir z autoLayout, ranksep/nodesep výchozí 300 při 300 dpi, clustery
  s margin=25 pro boundary/skupiny/deployment nody, pevné velikosti uzlů
  ze stylů, lhead/ltail pro deployment), spustí externí Graphviz
  `dot -Tsvg` a pozice i vrcholy hran přečte zpět z SVG. Bez Graphviz
  binárky napodobujeme tentýž vrstvený (Sugiyama/dot) algoritmus v JS
  (`src/core/autolayout.js`): lámání cyklů, přiřazení ranků nejdelší
  cestou, dummy uzly pro dlouhé hrany, barycentrická minimalizace
  křížení s výběrem nejlepšího pořadí, přiřazení souřadnic podle
  rank/node separation z DSL a polyline routing hran přes dummy vrcholy.
- **0.9.0–0.10.1**: ikony prvků, zvýraznění provázaných komponent při
  výběru v grafu, označení řádků s chybami/varováními s bublinou,
  sbalování sekcí podle složených závorek; ribbon, VS Code activity bar
  a resizable boční panel, ovládání zobrazení ukotvené vpravo dole;
  oprava zamrzání u velkých workspace (render jen aktuálního pohledu).
- **0.11.0 — fáze 7–10**:
  - Fáze 7: CLI `push`/`pull`/`lock`/`unlock` (Workspace API, HMAC),
    `merge` layoutu, MCP server (stdio, 5 nástrojů).
  - Fáze 8: statický export webu (index + stránky pohledů s inline SVG
    + dokumentace), vestavěná témata (default/AWS/Azure/GCP/Kubernetes)
    aplikovaná podle tagů; ikonový balíček originálu (5 509 ikon) není
    přibalen.
  - Fáze 9: component finder pro TS/JS (`src/core/components.js`),
    `!components <adresář>` v DSL a CLI `components`.
  - Fáze 10: asociace `.dsl`, kategorie balení; podpis/notarizace čeká
    na certifikáty vlastníka.
- Roadmapa fází 1–10 je tímto projitá; zbývající rozdíly viz
  `docs/PARITY.md` (!script/!plugin, přesný layout Graphvizu, server).

- **0.28.0** — druhý audit, opraveno vše vč. středních: cyklický include/extends, perspective bloky, deployment include expanze, expression tokenizer, JSON environment/scope/pořadí, API success:false, merge layoutu, HTML injection, omezení include při skenu složky, watcher/cache na includované soubory, výkon cross-highlightu, asociace .dsl, atomické ukládání, zpevnění updateru. 86/86 testů, parity 107/107, 82 bez varování, AWS vztahy 4=4. Vědomě ponecháno: dokumentace v DSL exportu jen jako komentáře (upstream DSL nemá inline formu), render nepovolených prvků v pohledu z JSON.

# Místenka – smlouva API

Závazný popis chování serveru. Platí pro obě implementace:

- **Node.js** (`src/node/`) – lokální vývoj, prefix `/api`,
- **PHP plugin pro WordPress** (`src/wordpress-plugin/`) – produkce, prefix `/?rest_route=/mistenka/v1` (web nemá „hezké“ trvalé odkazy).

Frontend zná jen prefix (`src/frontend/js/env.js`). Shodu ověřují sdílené testy `test/api.test.js`, které se spouští proti oběma serverům. **Změna chování = změna tohoto dokumentu + testu + obou implementací v jednom commitu.**

## Obecně

- Požadavky i odpovědi jsou JSON v UTF-8. Odpovědi API mají `Cache-Control: no-store`.
- Chyba: HTTP stav + `{ "error": "Česká zpráva pro uživatele", "code": "strojovy_kod" }`. Frontend zobrazuje `error` a rozhoduje se podle `code`.
- Kód místenky: 6 znaků `A–Z0–9`; generují se jen znaky `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`. Na vstupu se převádí na velká písmena.
- Datum lovu `date`: `YYYY-MM-DD`, kalendářní den v pásmu **Europe/Prague**. Okamžiky (`validFrom`, `reservedUntil`, …) jsou ISO 8601 v UTC.
- Částky jsou v **haléřích** (`amountHalere`, `priceHalere`), měna CZK.
- Držitel se identifikuje **číslem členské legitimace** (`memberId`): přesně 8 číslic (číslo pod čárovým kódem). Mezery se ignorují (`1234 5678` → `12345678`).

### Přístup držitele místenky

Operace s osobními údaji vyžadují jednu z hlaviček:

| Hlavička | Hodnota |
| --- | --- |
| `X-Mistenka-Token` | token z odpovědi `POST /orders` nebo z odkazu v e-mailu (`#t=…`) |
| `X-Mistenka-Member-Id` | číslo členské legitimace, na kterou je místenka vystavena |

Tokeny jsou náhodné (≥ 32 znaků base64url), server ukládá jen jejich SHA-256 hash. Jedna místenka může mít víc tokenů (prohlížeč, každý e-mail). Token v odkazu je ve fragmentu URL, takže se neposílá serveru ani do logů. Chybný přístup → `403 forbidden`.

Přihlášený uživatel nepotřebuje token ani číslo legitimace k místenkám, které patří k jeho účtu (viz Účty).

### Omezení počtu požadavků (na IP)

| Skupina | Limit |
| --- | --- |
| `POST /orders` | 10 / min |
| `GET /vouchers/{code}` | 20 / min |
| `GET /tickets/{code}` | 60 / min |
| neúspěšný přístup držitele (403/404) | 10 / 10 min, pak `429` i pro správné údaje |
| `POST /auth/register`, `/auth/magic-link`, `/auth/password-reset` (+ opakované `email_not_verified`) | 5 / 10 min |
| neúspěšné přihlášení (`invalid_credentials`, `invalid_otp`, `invalid_link`) | 10 / 10 min, pak `429` pro všechny `/auth/*` kromě odhlášení |

Překročení → `429 rate_limited`. Ve vývojovém režimu lze limity vypnout (testy).

## Konfigurace MO a revírů

Všechno, co se liší mezi organizacemi a revíry, je v konfiguraci (Node: `config/organization.json`, jiný soubor přes `MISTENKA_CONFIG`; WordPress: nastavení pluginu). Jedna instalace = jedna MO s jedním nebo více revíry. Struktura je **organizace → revír → mapa**: `reviry` je seznam odkazů na soubory revírů (`"reviry/<id>.json"`) nebo přímo objektů revíru, revír může odkazovat na mapu (`"map": "maps/<id>.json"`; bez odkazu se použije `maps/<id>.json`, pokud existuje). Odkazy jsou relativní ke složce `organization.json`. Vzor celé struktury je v `config/example/`; klíčové položky revíru:

| Položka | Význam |
| --- | --- |
| `id` | stálý identifikátor (`a-z0-9-`), ukládá se k místence |
| `priceCzk` | cena za den v Kč |
| `dailyCapacity` | max. počet místenek na den (vydané + nezaplacené s platnou rezervací) |
| `bookingDaysAhead` | jen pro čtení: kolik dní dopředu lze kupovat (dnešek + N). Jedna hodnota pro celou MO – `salesPolicy.bookingDaysAhead` v nastavení organizace (portál → Ceny a místa, výchozí 3); starší konfigurace převezmou hodnotu prvního revíru |
| `lateReturnDays` | jen pro čtení: kolik dní po konci dne lovu lze místenku odevzdat opožděně; pak se automaticky uzavře jako neodevzdaná. Hodnota je jedna pro celou MO – `returnPolicy.lateReturnDays` v nastavení organizace (portál → Limity a blokace, výchozí 7); starší konfigurace s lhůtou u revíru převezmou hodnotu prvního revíru |
| `subdistrictList`, `ticketSubdistricts` | podrevíry revíru `[{ number, name, area, priceCzk?, dailyCapacity? }]` a čísla podrevírů **v prodeji** (např. `[1]` nebo `[1, 2]`). Místenka platí pro **jeden** podrevír, který rybář vybere při nákupu; každý má vlastní cenu a počet míst na den (bez nich platí `priceCzk` / `dailyCapacity` revíru). Jediný podrevír v prodeji se vybere automaticky. Bez `ticketSubdistricts` je místenka na celý revír (cena a místa revíru). `GET /config` má u revíru navíc `saleSubdistricts: [{ number, name, area, priceCzk, dailyCapacity }]` (efektivní hodnoty). Podrevír se zobrazuje v rekapitulaci, na místence, v PDF, v e-mailech a při kontrole. Portál: ceny a místa v sekci Ceny a místa |
| `speciesRules` | volitelně jiný soubor pravidel druhů ryb než organizační |
| `speciesOverrides` | úpravy jednotlivých druhů pro revír, např. `[{ "id": "lin-obecny", "minLength": 30 }]` |
| `fishingHours`, `rules`, `notice`, `permitNote`, … | texty a pravidla pro UI |

Organizace: `limitPolicy` – automatická blokace (viz Limity). Konfigurace **nenastavuje e-maily**: odesílatele i příjemce upozornění správcům nastaví admin v portálu (E-mailoví klienti); starší klíče `organization.managerEmail` a `email` se ignorují.

### Pravidla druhů ryb

Seznam druhů, lovné míry, doby hájení a denní limity jsou v samostatném souboru, na který odkazuje konfigurace MO (`speciesRules`, např. `config/species/crs-smas-mp-2026-2027.json`, sestaveno podle Soupisu mimopstruhových revírů ÚS SMaS 2026–2027 a vyhlášky 197/2004 Sb.). Revír může použít jiný soubor nebo přepsat jednotlivé druhy (`speciesOverrides`). Výsledná pravidla revíru jsou v `GET /config` jako `reviry[].fishRules`:

| Položka druhu | Význam |
| --- | --- |
| `id`, `name`, `aliases`, `latin` | identifikace; při odevzdání se název i alias (bez ohledu na velikost písmen) převede na `name` |
| `minLength` | nejmenší lovná míra v cm (přísnější z vyhlášky a BPVRP) |
| `releaseFromLength` | ryba této délky a delší se musí vrátit (kapr od 70 cm) |
| `closedSeasons` | doby hájení `[{ from: "MM-DD", to: "MM-DD" }]` včetně, mohou přecházet přes konec roku; posuzuje se den lovu místenky |
| `weightFactor` | orientační koeficient odhadu hmotnosti: kg = k × délka³ / 100 000 |
| `maxLength` | orientační největší délka druhu v cm (zhruba rekord v ČR) – jen pro hlídání nereálných měr a vah, není to předpis |
| `invasive`, `note` | informace pro rybáře |

`dailyLimits`: `[{ id, label, species: [id…], maxCount }]` – nejvýše `maxCount` přisvojených kusů uvedených druhů na jednu místenku.

`periodLimits`: `[{ id, label, species: [id…], period: "week" | "month", maxCount, maxAreaHa?, source }]` – týdenní (kalendářní týden po–ne) a měsíční limity podle **všech vystavených místenek téhož čísla legitimace** v období dne lovu, i bez účtu. `maxAreaHa`: limit platí jen na místenkách, jejichž voda (největší z podrevírů místenky, jinak výměra revíru, údaj `area` „1,7 ha“) má nejvýš tuto výměru – např. kapr 2 ks týdně do 5 ha.

`limitsEnabled` (výchozí false), `sizeRulesEnabled` (výchozí true): hlídání limitů úlovků a lovných měr (nejmenší míra, hájení, povinné vrácení). Odhad hmotnosti podle `weightFactor` funguje vždy. Vypnuté limity se nepočítají nikde (odevzdání, kontrola porybným, místenka, účet) a nevedou k blokaci; vypnuté míry se nekontrolují při odevzdání a pravidla revíru je neukazují. Ve správě Rybáři → Míry, váhy a hájení.

`plausibility: { enabled, maxLength, maxWeight, weightTolerance }` – hlídání nereálných měr a vah (výchozí `{ enabled: false, maxLength: 1000, maxWeight: 1000, weightTolerance: 2.5 }`, ve správě zaškrtávátko „Hlídat nereálné míry a váhy“ v Míry, váhy a hájení):
- **Obecná hranice** `maxLength` (cm, 1–1000) a `maxWeight` (kg, 1–1000) jedné ryby: úlovek nad ní se při odevzdání odmítne (`400 invalid_catches`). Vypnuté hlídání = jen technická hranice 1000 cm a 1000 kg.
- **Odlehlé pozorování** (jen u známého druhu): délka nad `maxLength` druhu, nebo zapsaná hmotnost (ne `weightEstimated`), která se od odhadu podle `weightFactor` liší víc než `weightTolerance`× nahoru či dolů a zároveň o víc než 0,5 kg. Odevzdání **neblokuje**: úlovek dostane `catches[].suspect` (text) a místenka `suspicious: true` – obojí se uloží při odevzdání a pozdější změna pravidel ho nemění.

**Překročení žádného limitu (denního, týdenního ani měsíčního) neblokuje odevzdání ani nákup.** Místenka vidí jen své místenky; limity svazu platí na všech revírech dohromady.

### Limity v odpovědích

`OwnerTicket.limits` (u všech kromě zrušených; v `GET /me/tickets` se kvůli výkonu nevrací) a `WardenTicket.limits`:

```jsonc
[{ "id": "vyznamne-tyden", "label": "kapr, štika, … dohromady", "period": "week", "from": "2026-06-08", "to": "2026-06-14",
   "maxCount": 4, "count": 5, "exceeded": true, "source": "BPVRP bod 1 …" }]   // period "day" = jen tato místenka
```

Při odevzdání se překročené limity zapíšou (`limit_violations`) a správci dostanou e-mail `limit_exceeded` (příjemci upozornění z Emailoví klienti).

### Blokace nákupu

Aktivní blokace čísla legitimace → `POST /orders` vrátí `403 member_blocked` (zpráva s datem konce a důvodem). Blokaci zakládá správce ručně, nebo automaticky pravidlo `limitPolicy` v konfiguraci: `{ violationsBeforeBlock: 2, blockDays: 30 }` = po 2 místenkách s překročeným limitem v kalendářním roce blokace na 30 dní včetně dneška (`blockDays: null` = do konce roku; `violationsBeforeBlock: 0` = vypnuto). Automatická blokace pošle držiteli e-mail `member_blocked`.

**Další pravidla následků** (`penaltyPolicy` v nastavení organizace, portál → Limity a blokace): `{ lateReturn: { count, blockDays, includeUnreturned }, seizure: { count, blockDays } }` – po `count` opožděně odevzdaných (a při `includeUnreturned` i neodevzdaných, uzavřených po lhůtě) nebo zadržených místenkách v kalendářním roce (den lovu) se nákup automaticky zablokuje na `blockDays` dní včetně dneška (`null` = do konce roku; `count: 0` = vypnuto). Blokace má příčinu `cause`: `limits` | `late_return` | `seizure` | `manual` (v `GET /manage/blocks`). Odevzdání se nikdy neblokuje.

## Stavy místenky

Uložený stav (`pending_payment`, `issued`, `payment_expired`, `cancelled`) + čas určují stav v API (`status`):

| `status` | Kdy |
| --- | --- |
| `pending_payment` | objednávka čeká na platbu a rezervace ještě platí |
| `payment_expired` | rezervace vypršela bez spárované platby |
| `cancelled` | držitel nezaplacenou objednávku zrušil |
| `future` | vystavená, den lovu ještě nezačal |
| `active` | vystavená, probíhá den lovu (00:00–24:00 Praha) |
| `expired_unreturned` | den lovu skončil, neodevzdaná, lhůta pro opožděné odevzdání běží (`late: true`) |
| `closed_unreturned` | lhůta `lateReturnDays` uplynula bez odevzdání – uzavřena jako neodevzdaná, bez úlovku (`late: true`, `closedAt`) |
| `expired_returned` | odevzdaná (i během dne lovu); `late: true`, pokud po skončení dne lovu |
| `seized` | zadržená porybným (B2): neopravňuje k lovu, ale lze a je nutné ji odevzdat do `returnDeadline`; po dni lovu `late: true`. Po lhůtě → `closed_unreturned` |

`seized: true` v `PublicTicket` zůstává i po odevzdání nebo uzavření (místenka byla zadržena). Důvod a místo zadržení vidí jen držitel (`OwnerTicket.seizure: { at, reason, place } | null`) a porybný.

Místenka vzniká vždy jako objednávka. S poukazem nebo při ceně 0 Kč je rovnou `issued`, jinak `pending_payment` s rezervací na `payment.reservationMinutes`. **Místenka neopravňuje k lovu, dokud není vystavena.**

## Předpověď počasí

Není součástí API. Frontend ji načítá přímo z [Open-Meteo](https://open-meteo.com) podle `gps` revíru (`src/frontend/js/weather.js`); bez `gps` nebo při chybě se nezobrazí.

## Počasí po dnech (záznam)

Skutečné počasí každého dne na revíru se ukládá do tabulky `weather_days` (Node `lib/weather.js`, WordPress `includes/Weather.php`) a vrací se v bodech statistik (`weather`). Zdroj je [Open-Meteo](https://open-meteo.com) (data CC BY 4.0, bez klíče) podle `gps` revíru, jinak prvního podrevíru s GPS; denní hodnoty v čase Europe/Prague.

Plánovaná úloha `weather` (nejvýš jednou za 3 hodiny):

1. naimportuje přiložený soubor `config/weather/<revír>.json` ze složky konfigurace (`{ revirId, source, days: [{ date, tempMax, tempMin, windKmh, gustsKmh, windDir, cloudCover, weatherCode, precipitationMm, pressureHpa, sunrise, sunset }] }`); dny, které už v databázi jsou, nepřepíše. Soubor vytvoří `python scripts/weather-seed.py --from <začátek lovu>` a lokální build ho přibalí do ZIPu (MO-specifické, v gitu není),
2. stáhne chybějící dny od první vystavené místenky revíru (nejvýš 92 dní zpět, víc Open-Meteo nedrží) do dneška a **předpověď na 3 dny dopředu** (pro predikci); dnešek a budoucí dny jsou `final: false` a stahují se znovu, dokud neskončí.

`weather.fetch: false` v konfiguraci serveru vypne stahování (testy), import souboru běží dál. Zdroj je uveden na webu u předpovědi (karta počasí) a ve Statistikách pod tabulkou po dnech („Open-Meteo · CC BY 4.0“).

```jsonc
"weather": { "date": "2026-12-11", "final": true, "tempMax": 5.8, "tempMin": 0.2 /* °C den / noc */, "windKmh": 21.8, "gustsKmh": 42.1, "windDir": 255,
             "wind": "Z" /* odkud vane: S SV V JV J JZ Z SZ */, "cloudCover": 93 /* % */, "sky": "zataženo" /* slunečno <20 % · polojasno <50 · oblačno <85 · zataženo */,
             "weatherCode": 71 /* WMO */, "conditions": "sníh" /* bouřka · sníh · mrznoucí déšť · déšť · mrholení · mlha · null */,
             "precipitationMm": 7.7, "pressureHpa": 1000.4, "sunrise": "07:33", "sunset": "15:44" }
```

## Endpointy

### `GET /config`
Veřejná konfigurace: `organization` (`name`, `shortName`, `web`, `privacyUrl`, `contact`), `payment` (`mode`: `fake` | `fio`, `reservationMinutes`), `reviry[]` (včetně `species`), `today` (Praha), `now`, `devMode`, `testMode` (testovací režim – viz Testovací režim), `service: { launched, seasonOpen }` (viz Spuštění služby; `seasonOpen` = otevřená sezona dnes nebo v okně prodeje dopředu – rybáři se smí registrovat a přihlásit). Nikdy neobsahuje číslo účtu, IBAN ani tokeny.

GPS: revír bez podrevírů má společnou `gps: { lat, lon, label? }`; revír s podrevíry má `gps` u každé položky `subdistrictList` (společná GPS je pak jen pro počasí a jako náhradní poloha podrevíru bez GPS). Server kontroluje rozsah (šířka −90 až 90, délka −180 až 180). E-mail `ticket_issued` a rekapitulace zvýrazní **místo lovu** – podrevír místenky s jeho GPS, jinak celý revír s GPS revíru.

Revír má v `GET /config` navíc `map: { features } | null` – počet zakreslených prvků mapy; konfigurace má `mapTiles: { provider: "mapy", apiKey } | { provider: "osm" }` (podklad interaktivní mapy; klíč Mapy.com zadá admin v portálu – `GET` / `PUT /manage/settings/mapy` `{ apiKey }`, prázdný = OpenStreetMap, `400 invalid_mapy_key`, audit `mapy_key_changed` / `mapy_key_removed`; proměnná / konstanta `MISTENKA_MAPY_API_KEY` má přednost → `409 mapy_key_env`). Klíč není tajný (používá ho prohlížeč), chrání ho omezení na doménu v účtu Mapy.com.

### `GET /maps/{revirId}`
Mapa revíru pro interaktivní mapu: `{ revirId, map }`. `map` je GeoJSON `FeatureCollection` (souřadnice `[lon, lat]`), nebo `null` (mapa není zakreslena); `view: { center: [lat, lon], zoom, base }` je volitelný výchozí pohled. Neznámý revír `404 unknown_revir`. Stav podrevírů se do mapy neukládá: frontend podrevír, který není v `ticketSubdistricts` revíru (místenka na něj neplatí), kreslí šrafovaně s upozorněním; název podrevíru bez `name` bere ze `subdistrictList`. E-mail `ticket_issued` u revíru se zakreslenou mapou obsahuje odkaz na `map.html?revir=<id>` (bez obrázku). PDF (`GET /orders/{code}/pdf`, příloha e-mailu `ticket_issued`) a tisk místenky jsou černobílý lístek A5 bez odkazů (interaktivní informace jen v e-mailu).

| Druh (`properties.kind`) | Geometrie | Význam |
| --- | --- | --- |
| `revir`, `subdistrict`, `restricted` | `Polygon` | hranice revíru, podrevír (`number`, `name`), zákaz lovu |
| `path`, `restricted` | `LineString` | cesta, úsek se zákazem lovu |
| `parking`, `wc`, `entrance`, `info`, `danger`, `other` | `Point` | parkoviště, WC, vstup k vodě, informace, pozor, jiné místo |

Vlastnosti prvku: `kind` (povinné), `name` (do 80 znaků), `note` (do 300), `number` (podrevír). Nejvýš 300 prvků a 10 000 bodů, plochy uzavřené.

### `GET /reviry/{id}/availability`
`{ revirId, today, days: [{ date, capacity, taken, available, subdistricts: [{ number, name, priceCzk, capacity, taken, available }], closed, closedReason, closedCode }] }` pro dnešek až `bookingDaysAhead`. U revíru s podrevíry v prodeji jsou místa po podrevírech a `capacity` / `taken` / `available` dne jsou jejich součty; jinak je `subdistricts` prázdné. Uzavřený den (mimo sezonu nebo mimořádně uzavřený, viz Provoz) má `closed: true`, `available: 0`, důvod a kód (`out_of_season` | `revir_closed`); otevřený den má `closedReason` i `closedCode` `null`. Když jsou všechny dny `out_of_season`, úvodní stránka ukáže „sezona je uzavřená“. Neznámý revír → `404 unknown_revir`.

### `GET /announcements?revirId=`
Důležité zprávy pro úvodní stránku: `{ announcements: [{ id, revirId, title, text, validFrom, validTo, pinned }] }` – nejvýš 3 aktivní (platné dnes) pro revír nebo celou MO (`revirId: null`), připnuté první, pak nejnovější.

### `POST /orders`
Tělo: `{ revirId, date, subdistrict?, memberId, firstName, lastName, birthDate, email, declaration: true, voucherCode? }`. `subdistrict` = číslo podrevíru – povinné u revíru s více podrevíry v prodeji (cena a kapacita podle podrevíru), u jediného se doplní samo, u revíru bez podrevírů se ignoruje. Místenka (`<PublicTicket>` a odvozené tvary) má `subdistrict: { number, label } | null` (`label` např. „2 – Dolní nádrž“). Objednávka přihlášeného uživatele se uloží k jeho účtu (bez ohledu na zadané údaje; frontend je předvyplní z účtu).

Odpověď `201`: `{ token, ticket: <OwnerTicket> }`. U nezaplacené objednávky obsahuje `ticket.payment` (viz níže). Server odešle e-mail s pokyny k platbě, nebo rovnou s místenkou.

| Chyba | `code` |
| --- | --- |
| 400 | `unknown_revir`, `invalid_subdistrict` (chybí nebo neprodávaný podrevír), `invalid_date` (mimo dnešek…`bookingDaysAhead`), `invalid_member_id` (8 číslic), `invalid_name`, `invalid_birth_date`, `invalid_email`, `declaration_required`, `invalid_voucher` |
| 403 | `member_blocked` |
| 409 | `sold_out` (v revíru, příp. ve vybraném podrevíru), `duplicate_ticket` (rybář – číslo legitimace – už má na tento den a stejný podrevír místenku podle pravidla `salesPolicy.ticketsPerDay`: `unreturned` (výchozí) = vystavenou neodevzdanou, `one` = jakoukoli vystavenou, `none` = bez kontroly; rezervace čekající na platbu blokuje vždy kromě `none`; místenka na celý revír se kryje s každým podrevírem; ve správě Ceny a místa), `voucher_used`, `out_of_season`, `revir_closed` |

Kapacita, poukaz i vytvoření se provádějí v jedné transakci; poukaz se odepíše jen při úspěšném vytvoření.

### `GET /orders/{code}` 🔒
`<OwnerTicket>` – úplné údaje pro držitele. `receipt` = poznámka o dokladu na lístku (tisk, PDF), např. „Doklad o zaplacení místenky ABC123 · 200 Kč převodem · vystaveno 10. 6. 2026 10:01“ (`hotově` u ruční místenky, „Doklad o vystavení … uhrazeno poukazem / zdarma“); `null`, dokud místenka není vystavená. Není to daňový doklad.

### `GET /orders/{code}/pdf` 🔒
PDF lístku místenky (`application/pdf`, příloha `mistenka-<kód>.pdf`): A5 na výšku, vektorové s vloženými písmy Mistenka Sans / Mistenka Mono (zmenšené Liberation Fonts, SIL OFL – `src/node/fonts`, plugin `fonts/`, vytváří `scripts/build-fonts.py`; text jde kopírovat přes ToUnicode), stejný obsah jako tisk – kód, údaje, QR na kontrolu platnosti (`status.html?code=`), odevzdání, poznámka o dokladu, pruh u místenky, která neplatí k lovu (nebo z testovacího webu). Jen vystavená místenka, jinak `409 not_issued`; přístup jako `GET /orders/{code}`. Stejné PDF dostane rybář jako **přílohu e-mailu `ticket_issued`** (vytvoří se až při odeslání z fronty; nepodaří-li se, e-mail odejde bez přílohy).

### `POST /orders/{code}/cancel` 🔒
Zruší nezaplacenou objednávku (`pending_payment` nebo `payment_expired`) a uvolní místo. Jinak `409 not_cancellable`.

### `GET /tickets/{code}`
Veřejná kontrola – smí ji provést kdokoli (QR kód na místence, ruční zadání kódu), vrací jen `<PublicTicket>` a nic nemění. Plnou kontrolu a zadržení má porybný (viz Porybný).  Neexistuje → `404 not_found`, špatný formát → `400 invalid_code`.

### `POST /tickets/{code}/return` 🔒
Tělo: `{ noCatch: boolean, catches: [{ species, length, weight?, weightEstimated? }] }`

- `noCatch: true` ⇒ `catches` musí být prázdné; jinak alespoň jeden úlovek (`catches_required`).
- `species` 1–60 znaků; známý druh (název nebo alias) se zapíše jako `name` z pravidel. Neznámý druh se přijme tak, jak je zadán. `length` > 0 cm; `weight` volitelně > 0 kg; obě nejvýše podle obecné hranice `fishRules.plausibility` (při vypnutém hlídání 1000 cm a 1000 kg), jinak `400 invalid_catches`; `weightEstimated` = váha je odhad z délky.
- Odlehlé pozorování (`plausibility`, viz Pravidla druhů ryb) odevzdání **neblokuje**: úlovek má `catches[].suspect` (text, jinak `null`), místenka `suspicious: true`. Vidí to rybář v odpovědi, porybný i správce (filtr `status=suspicious`).
- Doba hájení (podle dne lovu), `minLength` a `releaseFromLength` odevzdání **neblokují** – rozhodují pravidla v RIS. Úlovek s možným porušením má v `catches[].warning` text upozornění (jinak `null`); stejně ho vidí porybný (`GET /warden/tickets/:code`) a správce v detailu místenky. Počítá se podle aktuálních pravidel revíru, při `sizeRulesEnabled: false` je vždy `null`. Překročený limit (denní, týdenní, měsíční) odevzdání **neblokuje**: odpověď nese `limits` s `exceeded: true`, správce dostane e-mail.
- Odevzdat lze stav `active` a `expired_unreturned`, tj. do `returnDeadline` (= konec dne lovu + `lateReturnDays`). Odevzdání po konci dne lovu má `late: true`. Stav `closed_unreturned` → `409 return_closed`.

| Chyba | `code` |
| --- | --- |
| 400 | `invalid_catches`, `catches_required` |
| 409 | `not_issued`, `too_early`, `already_returned`, `return_closed` |

Odpověď `200`: `<OwnerTicket>` se stavem `expired_returned`.

### `GET /vouchers/{code}`
`{ code, valid, usedAt, revirId }` (`revirId: null` = platí pro všechny revíry). Špatný formát (≠ 16 znaků `A–Z0–9`) → `400 invalid_voucher`.

## Účty

Nákup bez účtu funguje dál. Účet předvyplňuje formulář, drží historii místenek a nese role.

### Role

Sada oprávnění (`roles: ["member", …]`), ne žebříček. `member` má každý účet.

| Role | Přiděluje | Oprávnění |
| --- | --- | --- |
| `member` | registrace | vlastní účet a místenky |
| `warden` | `manager` nebo `admin` | plná kontrola a zadržení místenky (B2) |
| `manager` | `admin` | manažerský portál (`/manage/*`) |
| `admin` | `admin` | jako `manager` + přidělování rolí `manager`/`admin` |

- Admin **musí** mít zapnutou 2FA; bez ní vrací všechny `/manage/*` `403 mfa_required` a `user.mfaRequired = true`. Pro ostatní je 2FA volitelná, ale když ji mají zapnutou, kód je povinný při každém přihlášení (heslem, odkazem, obnovou hesla).
- **Záložní kódy 2FA**: při zapnutí 2FA (i v průvodci založením admina) vrátí server jednou 10 jednorázových kódů `abcde-fghjk` (ukládá se jen SHA-256, sloupec `users.totp_recovery`). Záložní kód jde zadat všude místo kódu z aplikace (`otp` – přihlášení, potvrzení citlivých akcí, vypnutí 2FA, nové kódy); pozná se podle délky 10 znaků (velikost písmen, mezery a pomlčky nehrají roli). Po použití se smaže, audit `recovery_code_used` a e-mail uživateli `recovery_code_used`. Nová sada (`POST /me/2fa/recovery-codes`) zneplatní starou (audit `recovery_codes_generated`). Ověřovací aplikace nemusí být v telefonu (klíč jde zadat ručně, např. YubiKey + Yubico Authenticator, KeePassXC, rozšíření prohlížeče).
- Posledního admina nelze odebrat ani smazat (`409 last_admin`). Role kromě `member` lze dát jen účtu s ověřeným e-mailem (`409 user_not_verified`).
- Prvního admina zakládá **průvodce prvním spuštěním** (viz níže); ve WordPressu odkaz na průvodce vygeneruje administrátor webu v Nastavení → Místenka.
- **Účet jen pro správu:** `memberId` a `birthDate` jsou u účtu s rolí `manager`/`admin` volitelné (`staffOnly: true`, když číslo legitimace chybí). Běžný uživatel je mít musí. Správce si je může doplnit a pak z účtu kupovat místenky.

### Přihlášení, relace a CSRF

- Relace je v cookie `mistenka_session` (`HttpOnly`, `SameSite=Lax`, na HTTPS `Secure`), na serveru jen SHA-256 hash. Platnost 30 dní, pro správce a adminy 12 hodin.
- Každá **měnící** žádost (ne `GET`) s platnou relací musí mít hlavičku `X-Mistenka-Csrf` s hodnotou `csrf` z `GET /auth/me` nebo z odpovědi na přihlášení; jinak `403 csrf_failed`. Výjimkou jsou endpointy, které relaci vytvářejí nebo ji nepotřebují (`/auth/login`, `/auth/register`, `/auth/verify`, `/auth/magic-link`, `/auth/magic`, `/auth/password-reset`, `/auth/password-reset/confirm`, `/auth/email/confirm`, `/setup`, `/requests/view`, `/requests/decide`). WordPress plugin má vlastní účty, relace i CSRF token (tabulky pluginu) – rybáři nejsou uživateli WordPressu a cookie přihlášení do WordPressu se nepoužívá.
- Odpovědi neprozrazují existenci účtu: `register` pro existující ověřený e-mail vrátí totéž a pošle e-mail `account_exists`; `magic-link` a `password-reset` vrací vždy `{ sent: true }`. Výjimka: obsazené číslo legitimace → `409 member_id_taken`.
- Odkazy z e-mailů vedou na `account.html#<druh>=<token>` (token ve fragmentu). Jsou jednorázové; nový odkaz stejného účelu ruší starý. Neplatný, použitý nebo prošlý → `400 invalid_link`.

| Odkaz | Fragment | Platnost |
| --- | --- | --- |
| ověření registrace | `#verify=` | 48 h |
| přihlášení bez hesla | `#login=` | 15 min |
| obnova hesla | `#reset=` | 60 min |
| potvrzení nového e-mailu | `#email=` | 24 h |

- Heslo je volitelné (bez něj jen přihlášení odkazem), jinak 8–200 znaků (`400 weak_password`). E-mail se porovnává bez ohledu na velikost písmen.
- Ověření e-mailu (i přihlášení odkazem nebo obnova hesla, které vlastnictví adresy také prokazují) připojí k účtu dřívější místenky bez účtu se **stejným číslem legitimace a e-mailem**.
- Neověřené účty se plánovanou úlohou smažou po 48 h; jejich číslo legitimace se tím uvolní.

### Průvodce prvním spuštěním

Dokud neexistuje žádný admin, server při startu vypíše do konzole jednorázový odkaz `setup.html#<token>` (platí 60 min, každý start vytvoří nový a předchozí zneplatní; nouzově `npm run user -- setup`). Ve WordPressu odkaz vygeneruje administrátor webu tlačítkem v Nastavení → Místenka. Kdo nemá přístup ke konzoli ani k administraci webu, admina nezaloží. Admin vzniká rovnou s ověřeným e-mailem a zapnutou 2FA; pak je průvodce vypnutý.

| Endpoint | Tělo | Odpověď / chyby |
| --- | --- | --- |
| `GET /setup` | – | `{ needed }` |
| `POST /setup/2fa` | `{ token }` | `{ secret, otpauthUrl }`; `400 invalid_setup_token`, `404 setup_closed` |
| `POST /setup` | `{ token, email, firstName, lastName, password, otp }` | `{ user, csrf, recoveryCodes }` + cookie; `400 invalid_otp`, `weak_password`, …; `409 two_factor_not_setup`, `email_taken`; `404 setup_closed` |

### Endpointy účtu

| Endpoint | Tělo | Odpověď / chyby |
| --- | --- | --- |
| `GET /auth/me` | – | `{ user: <User> \| null, csrf }` (vždy `200`) |
| `POST /auth/register` | `{ email, firstName, lastName, birthDate, memberId, password?, consent: true, wardenRequest?, newsletter? }` (`wardenRequest: true` = „Jsem porybný“, žádost se odešle po ověření e-mailu; `newsletter: true` = souhlas s odběrem novinek) | `{ sent: true }`; `400 invalid_email`, `invalid_name`, `invalid_birth_date`, `invalid_member_id`, `weak_password`, `consent_required`; `409 member_id_taken`, `409 service_not_launched` (před spuštěním služby) |
| `POST /auth/verify` | `{ token }` | `{ user, csrf }` + cookie; `400 invalid_link` |
| `POST /auth/login` | `{ email, password, otp? }` | `{ user, csrf }` + cookie; `401 invalid_credentials`, `401 otp_required`, `401 invalid_otp`, `403 email_not_verified` (pošle nový ověřovací odkaz), `409 service_not_launched` (rybář před spuštěním služby), `409 season_closed` (rybář při uzavřené sezoně – ani dnes, ani v okně prodeje dopředu `salesPolicy.bookingDaysAhead` není otevřená žádná sezona; sezona od soboty tedy pustí rybáře už ve čtvrtek); správce a admin se přihlásí vždy. Registrace vrací stejné kódy, žádosti o odkaz rybářům v té době nic nepošlou |
| `POST /auth/magic-link` | `{ email }` | `{ sent: true }` |
| `POST /auth/magic` | `{ token, otp? }` | `{ user, csrf }` + cookie; `400 invalid_link`, `401 otp_required`/`invalid_otp` (odkaz pak zůstává platný) |
| `POST /auth/password-reset` | `{ email }` | `{ sent: true }` |
| `POST /auth/password-reset/confirm` | `{ token, password, otp? }` | `{ user, csrf }` + cookie; odhlásí ostatní relace |
| `POST /auth/email/confirm` | `{ token }` | `{ user }`; `409 email_taken` |
| `POST /auth/logout` | – | `{ ok: true }`, smaže cookie |
| `PATCH /me` 👤 | `{ firstName?, lastName?, birthDate?, memberId?, email?, newsletter? }` | `{ user, emailChangePending }` – nový e-mail se změní až po potvrzení odkazem; `newsletter` zapne / vypne odběr novinek (čas souhlasu se ukládá); `409 member_id_taken`, `email_taken` |
| `POST /newsletter/subscribe` | `{ token }` (z pozvánky `account.html#newsletter-on=<token>`; stránka se nejdřív zeptá na potvrzení; bez přihlášení a CSRF) | `{ subscribed: true }` – zapne odběr (souhlas s časem) jen u účtu s ověřeným e-mailem; neznámý token vrátí totéž; `400 invalid_token` |
| `POST /newsletter/unsubscribe` | `{ token }` (z odkazu `account.html#newsletter-off=<token>` v e-mailu s novinkami; bez přihlášení a CSRF) | `{ unsubscribed: true }` – odhlásí odběr novinek; neznámý token vrátí totéž (nic se neprozradí); `400 invalid_token` |
| `PUT /me/password` 👤 | `{ currentPassword, newPassword }` (`currentPassword` jen pokud účet heslo má) | `{ user }`; `400 wrong_password`; odhlásí ostatní relace |
| `POST /me/delete` 👤 | `{ confirm: true, password? }` | `{ deleted: true }` + smaže cookie; místenky zůstanou bez vazby na účet; `400 confirm_required`, `wrong_password`; `409 last_admin` |
| `GET /me/tickets` 👤 | – | `{ tickets: [<OwnerTicket>] }`, nejnovější den lovu první |
| `POST /me/warden-request` 👤 | `{ note? }` | `{ user }` – žádost „Jsem porybný“ (viz Notifikace); `409 already_warden`, `request_pending` |
| `GET /me/limits?revirId=` 👤 | – | `{ date, revirId, limits: [...], blocked }` – týdenní a měsíční limity člena k dnešku (bez čísla legitimace prázdné) |
| `GET /me/stats` 👤 | – | `{ visits, returned, catches, totalWeight, avgLength, successRate, biggest, heaviest, bestTrip, species: [{ species, count, maxLength }], years: [{ year, visits, catches }] }` – osobní statistika z vystavených místenek účtu, jejichž den lovu nastal. `biggest`/`heaviest`: `{ species, length, weight, date, revir, subdistrict }`; `bestTrip` (nejvíc úlovků): `{ date, revir, subdistrict, catches, weight, avgLength }`; `avgLength` = průměrná délka úlovků v cm; `successRate` = % odevzdaných místenek s úlovkem (null bez odevzdání) |
| `GET /me/community` 👤 | – | `{ lastDay, biggest, bestTrip }` – „Jak se posledně dařilo ostatním?“, bez osobních údajů, za všechny revíry. `lastDay` = poslední den lovu před dneškem s odevzdanými místenkami: `{ date, anglers, issued, pressure, expectedAnglers, catches, totalWeight, avgPerAngler, avgLength, successRate, maxLength, maxPerTicket, recordDayCatches }` (null bez dat); `issued` = vystavené místenky toho dne, `pressure` = rybářský tlak vůči obvyklému (viz **Rybářský tlak** u přehledů; null bez srovnání), `expectedAnglers` = obvyklý počet rybářů toho dne. `biggest`: `{ species, length, weight, date, revir, subdistrict }`; `bestTrip` (nejvíc úlovků, při shodě vyšší hmotnost): `{ date, revir, subdistrict, catches, weight, avgLength }` |
| `POST /me/2fa/setup` 👤 | – | `{ secret, otpauthUrl }` (TOTP, SHA-1, 6 číslic, 30 s); `409 two_factor_enabled` |
| `POST /me/2fa/enable` 👤 | `{ otp }` | `{ user, recoveryCodes }` (10 záložních kódů, zobrazí se jen teď); `400 invalid_otp`, `409 two_factor_not_setup` |
| `POST /me/2fa/disable` 👤 | `{ otp }` (kód z aplikace nebo záložní) | `{ user }`; `400 invalid_otp`; admin → `409 two_factor_required` |
| `POST /me/2fa/recovery-codes` 👤 | `{ otp }` (kód z aplikace nebo záložní) | `{ user, recoveryCodes }` – nová sada, stará přestane platit; `400 invalid_otp`, `409 two_factor_disabled` |
| `GET /manage/users?q=&role=` 🛠 | stránkování | `{ total, users: [<StaffUser>], counts: { admin, manager, warden, member } }` (max. 100 na stránku, hledá v e-mailu, jménu a čísle legitimace; `role` = `admin` \| `manager` \| `warden` – účty s touto rolí, `member` – rybáři bez další role; jinak `400 invalid_roles`) |
| `POST /manage/users` 🛠 (jen admin) | `{ email, firstName, lastName, roles: ["manager"] \| ["admin"] }` | `201 { user: <StaffUser> }` – účet jen pro správu s ověřeným e-mailem; pozvaný dostane e-mail `staff_invite` s odkazem `account.html#invite=<token>` (72 h), heslo nastaví přes `POST /auth/password-reset/confirm`; `400 invalid_roles`, `403 forbidden_role`, `409 email_taken` |
| `GET /manage/violations` 🛠 | stránkování | `{ total, violations: [{ id, code, date, memberId, holder, label, period, from, to, count, maxCount, createdAt, blocked }] }` (max. 200 na stránku) |
| `GET /manage/blocks` 🛠 | stránkování (max. 200) | `{ total, blocks: [{ id, memberId, holder, reason, until, source: "manual" \| "auto", createdAt, liftedAt, active }] }` |
| `POST /manage/blocks` 🛠 | `{ memberId, reason, until? }` (`until` YYYY-MM-DD včetně, bez = do zrušení) | `201 { block }`; `400 invalid_member_id`, `invalid_reason`, `invalid_date`; `409 already_blocked` |
| `POST /manage/blocks/{id}/lift` 🛠 | – | `{ block }`; `404`, `409 already_lifted` |
| `PUT /manage/users/{id}/roles` 🛠 | `{ roles: [...] }` | `{ user: <StaffUser> }`; `400 invalid_roles`, `403 forbidden_role` (správce mění jen `warden`), `404`, `409 last_admin`, `user_not_verified`; změna se zapíše do auditu |

👤 = přihlášený uživatel (jinak `401 unauthorized`). 🛠 = `manager` nebo `admin` (jinak `403 forbidden_role`, admin bez 2FA `403 mfa_required`). TOTP kód lze použít jen jednou (ochrana proti opakování), tolerance ±30 s.

```jsonc
// User
{ "id": 7, "email": "eva@example.cz", "firstName": "Eva", "lastName": "Nováková", "birthDate": "1988-02-03", "memberId": "12345678",
  "staffOnly": false, "roles": ["member", "warden"], "emailVerified": true, "hasPassword": true, "twoFactor": false, "recoveryCodesLeft": null, "newsletter": false, "mfaRequired": false,
  "wardenRequest": null /* poslední žádost „Jsem porybný“: { id, status: "pending" | "approved" | "rejected", createdAt, decidedAt, decisionNote } */, "createdAt": "…" }
// StaffUser = User bez birthDate, hasPassword, mfaRequired, wardenRequest a recoveryCodesLeft
```

## Notifikace

Žádosti a upozornění, které čekají na rozhodnutí správce (portál → **Notifikace**, e-mail příjemcům upozornění z E-mailových klientů). Každá notifikace má `kind`; zatím existuje jediný druh `warden_request`, další mohou přibýt se stejnými endpointy (frontend zobrazí neznámý druh obecně).

### Žádost „Jsem porybný“ (`warden_request`)

Uživatel může při registraci nebo v účtu zaškrtnout **„Jsem porybný“** (smí jen porybný – rybářská stráž MO nebo státní rybářská stráž). Žádost dostane správce:

- v manažerském portálu, sekce **Notifikace** (správce i admin; počet čekajících je v menu),
- e-mailem `warden_request` (příjemci upozornění z Emailoví klienti) s tlačítky **Schválit** / **Zamítnout** a odkazem do portálu. Tlačítka vedou na `request.html#t=<token>&a=approve|reject`, kde se rozhodnutí teprve potvrdí (samotné otevření odkazu nic nemění – poštovní skenery odkazy otevírají). Token platí 7 dní a jde použít jen jednou.

Žádost z registrace se odešle až po ověření e-mailu. Schválení přidá roli `warden` (zapíše se do auditu jako změna rolí); žadatel dostane e-mail `warden_request_approved` / `warden_request_rejected` s případnou poznámkou správce.

| Endpoint | Tělo | Odpověď / chyby |
| --- | --- | --- |
| `GET /manage/notifications` 🛠 | `?state=open` jen čekající (výchozí všechny), stránkování (max. 200) | `{ total, notifications: [<Notification>], pending }` – čekající první; `pending` = počet všech čekajících |
| `POST /manage/notifications/{id}/approve`, `/reject` 🛠 | `{ note? }` | `{ notification }`; `404`, `409 already_decided` |
| `POST /requests/view` | `{ token }` | `{ notification }` – náhled z odkazu v e-mailu (bez přihlášení); `400 invalid_link` (neplatný, prošlý nebo vyřízený) |
| `POST /requests/decide` | `{ token, action: "approve" \| "reject", note? }` | `{ notification }`; `400 invalid_action`, `invalid_link` |

Neúspěšné pokusy s tokenem se počítají do limitu neúspěšných přihlášení (10 / 10 min).

```jsonc
// Notification
{ "id": 3, "kind": "warden_request", "status": "pending", "note": "Rybářská stráž MO", "createdAt": "…",
  "user": { "id": 7, "name": "Eva Nováková", "email": "…", "memberId": "12345678", "roles": ["member"] },
  "decidedAt": null, "decidedBy": "", "decidedVia": null /* portal | email */, "decisionNote": "" }
```

## E-mailoví klienti (SMTP účty)

Portál → **Admin → Emailoví klienti**. Organizace může mít víc poštovních účtů; každá skupina e-mailů má svého odesílatele:

| Skupina | E-maily |
| --- | --- |
| `tickets` – Místenky | `payment_instructions`, `ticket_issued`, `return_reminder`, `ticket_closed`, `ticket_seized`, `ticket_cancelled`, `catches_corrected`, `closure_notice`, `member_blocked` |
| `accounts` – Účty | `account_verify`, `account_exists`, `magic_link`, `password_reset`, `email_change`, `staff_invite`, `account_deleted`, `recovery_code_used`, `warden_request_approved`, `warden_request_rejected` |
| `notices` – Upozornění správců | `warden_request`, `seizure_notice`, `limit_exceeded`, `season_report`, `payment_settings_changed`, `database_auto_restored` |
| `bugs` – Hlášení chyb | `bug_report` (všem adminům) |
| `newsletter` – Newsletter (**nepovinná**: bez odesílatele web běží, `missing` ji neuvádí) | `stocking_news` – oznámení zarybnění odběratelům novinek; `season_news` – oznámení o sezoně a mimořádném uzavření; `newsletter_invite` – pozvánka k odběru |

- Účty zakládá, upravuje, testuje a maže **jen admin**; odesílatele skupin může vybrat správce i admin (API), v UI je sekce jen pro admina.
- Odesílatelem skupiny může být jen **ověřený** účet = úspěšně odeslaný testovací e-mail. Změna adresy odesílatele, serveru, portu, šifrování, přihlašovacího jména nebo hesla ověření zruší; neověřený přiřazený účet se nepoužije, dokud ho admin znovu neotestuje.
- **Výchozí odesílání neexistuje.** E-mail skupiny bez ověřeného odesílatele neodejde: ve frontě dostane chybu „Skupina … nemá odesílatele“ a odejde, jakmile správce odesílatele nastaví. Ostatní skupiny neblokuje.
- **Příjemci upozornění správcům** (`noticeRecipients`, 1–10 adres) dostávají e-maily skupiny `notices` určené správě: `warden_request`, `seizure_notice`, `limit_exceeded`, `season_report`. (`payment_settings_changed` a `database_auto_restored` chodí všem adminům.)
- `ready` = všechny skupiny mají ověřeného odesílatele a je nastaven aspoň jeden příjemce upozornění; `missing` = co chybí (`tickets`, `accounts`, `notices`, `noticeRecipients`). Bez `ready` nejde otevřít první sezonu (viz Spuštění služby).
- Heslo se ukládá šifrovaně (AES-256-GCM, klíč `secret.key` v datové složce, případně `MISTENKA_SECRET_KEY` – ve WordPressu jde ve wp-admin přešifrovat na soubor) a **nikdy se nevrací** do API. Prázdné heslo při úpravě = beze změny.
- Odesílá vlastní SMTP klient bez knihoven (Node `lib/smtp.js`, WordPress `includes/Smtp.php` – nezávisle na `wp_mail()`, PHPMaileru i pluginech typu WP Mail SMTP): `ssl` = TLS hned po připojení (465), `tls` = STARTTLS (587, server ho musí nabízet), `none` = bez šifrování (25); přihlášení AUTH PLAIN, jinak LOGIN; certifikát serveru se ověřuje. Zpráva multipart/alternative (text + HTML), UTF-8. Vývoj (`MISTENKA_MAIL_TRANSPORT=file`, v Node výchozí s `MISTENKA_DEV`) e-maily jen ukládá do `outbox/` v datové složce, i test účtu.

| Endpoint | Tělo | Odpověď / chyby |
| --- | --- | --- |
| `GET /manage/email/accounts` 🛠 | – | `{ accounts: [<EmailAccount>], senders: { tickets, accounts, notices }, noticeRecipients: [e-mail], groups: [{ id, label, help, optional }], ready, missing: [..], delivery: "smtp" \| "file", canEdit }` |
| `GET /manage/newsletter` 🛡 admin | – | `{ subscribers, candidates, lastInvite: { at, by, count } \| null, nextInviteAt, senderReady }` – `candidates` = účty s ověřeným e-mailem bez odběru |
| `POST /manage/newsletter/invite` 🛡 admin | `{ otp }` (2FA nebo záložní kód) | stav jako výše + `queued` – každému kandidátovi e-mail `newsletter_invite` s odkazem na zapnutí; odběr se zapne až jeho potvrzením. Jednou za 180 dní; audit `newsletter_invite_sent`; `409 newsletter_sender_missing`, `invite_too_soon`; `400 invalid_otp` |
| `POST /manage/email/accounts` 🛠 (jen admin) | `{ label?, fromEmail, fromName?, host, port, encryption: "ssl" \| "tls" \| "none", username?, password? }` | `201 { account }`; `400 invalid_email`, `invalid_host`, `invalid_port`, `invalid_encryption`, `invalid_label`; `403 forbidden_role` |
| `PUT /manage/email/accounts/{id}` 🛠 (jen admin) | totéž | `{ account }`; `404` |
| `DELETE /manage/email/accounts/{id}` 🛠 (jen admin) | – | `{ deleted: true }`; skupiny, které účet používaly, zůstanou bez odesílatele |
| `POST /manage/email/accounts/{id}/verify` 🛠 (jen admin) | `{ to? }` (výchozí e-mail admina) | `{ account }` s `verified: true`; `400 smtp_failed` se zprávou serveru (uloží se do `lastError`) |
| `PUT /manage/email/senders` 🛠 | `{ tickets?, accounts?, notices?, noticeRecipients? }` (id účtu nebo `null` = bez odesílatele; příjemci jako pole nebo text oddělený čárkami, malá písmena, bez duplicit) | jako `GET`; `400 invalid_email`, `404`, `409 account_not_verified` |

```jsonc
// EmailAccount
{ "id": 1, "label": "Místenka", "fromEmail": "mistenka@…", "fromName": "Místenka – MO Karviná", "host": "smtp.websupport.cz", "port": 465, "encryption": "ssl",
  "username": "mistenka@…", "hasPassword": true, "verified": true, "verifiedAt": "…", "verifiedTo": "admin@…", "lastError": null, "usedFor": ["tickets"], "createdAt": "…", "updatedAt": "…" }
```

## Hlášení chyb

Tlačítko s broukem v horním panelu (nalevo od přihlášení) otevře formulář: popis (povinný), e-mail pro odpověď (jen nepřihlášený), volitelný snímek obrazovky (soubor nebo vložení ze schránky; prohlížeč ho zmenší a převede na JPEG) a automaticky čas, stránka, prohlížeč, velikost okna a záznam posledních událostí (posledních 60 v rámci záložky: načtení stránek, volání API s výsledkem a dobou, chyby skriptů, zobrazené hlášky; bez parametrů adres, s maskovanými kódy místenek, bez těl požadavků). Každé hlášení dostanou e-mailem všichni admini (skupina `bugs` – Hlášení chyb v E-mailových klientech). Portál: **Admin → Hlášení chyb**.

| Endpoint | Tělo | Odpověď / chyby |
| --- | --- | --- |
| `POST /bug-reports` | `{ description, contactEmail?, url, userAgent, viewport, clientTime, log: [{ at, type, message, page }], screenshot? }` (`screenshot` = data URL PNG/JPEG/WebP do ~1,5 MB; `url` se uloží bez parametrů a kotvy; přihlášený uživatel se připojí automaticky) | `201 { id }`; `400 invalid_description` (10–4000 znaků), `invalid_email`, `invalid_screenshot`; `429` (5 / 10 min) |
| `GET /manage/bug-reports?status=` 🛡 admin | `status`: `new` \| `in_progress` \| `resolved` \| `wontfix` (prázdné = vše), stránkování (max. 500) | `{ total, reports: [{ id, createdAt, status, priority, description, url, user, contactEmail, hasScreenshot, githubUrl, note, updatedAt, resolvedAt }], counts: { new, in_progress, resolved, wontfix }, github: { configured, repo } }` |
| `GET /manage/bug-reports/{id}` 🛡 admin | – | `{ report }` navíc s `userAgent`, `viewport`, `clientTime`, `log`, `screenshot` |
| `PATCH /manage/bug-reports/{id}` 🛡 admin | `{ status?, priority?: "low" \| "normal" \| "high" \| "critical", note?, githubUrl? }` | `{ report }`; `400 invalid_status`, `invalid_priority`, `invalid_github_url` (jen `https://github.com/…/issues/N`) |
| `POST /manage/bug-reports/{id}/github` 🛡 admin | – | `{ report }` s `githubUrl` (založí issue přes GitHub API, bez osobních údajů a snímku; nové hlášení přejde na `in_progress`); `409 github_not_configured`, `409 already_on_github`, `502 github_failed` |

GitHub: admin zadá repozitář (`vlastník/repozitář`, výchozí `sgtkingo/Mistenka`; prázdný = výchozí) a token (fine-grained, oprávnění Issues: Read and write) v portálu (Hlášení chyb → Napojení na GitHub, `PUT /manage/settings/github`); přednost mají Node proměnné `MISTENKA_GITHUB_TOKEN` / `MISTENKA_GITHUB_REPO`, ve WordPressu stejnojmenné konstanty ve `wp-config.php`. Bez napojení portál nabídne zkopírování textu pro ruční založení issue. Uchovávání: snímek obrazovky se maže po 90 dnech, vyřízené hlášení (`resolved`, `wontfix`) rok po vyřízení.

## Provoz (B4)

Správa pro `manager`/`admin` (🛠, jinak `401`/`403 forbidden_role`). `revirId: null` = všechny revíry organizace. Mazání je měkké a zapisuje se do auditu.

**Důležité zprávy** – nahrazují `notice` v konfiguraci (při prvním spuštění se převedou do DB).

| Endpoint | Tělo | Odpověď / chyby |
| --- | --- | --- |
| `GET /manage/announcements` | – | `{ announcements: [{ …, revirName, active, createdAt, updatedAt }], maxPublic: 3 }` |
| `POST /manage/announcements` | `{ title, text?, revirId?, validFrom?, validTo?, pinned? }` | `201 { announcement }`; `400 invalid_title` (1–120), `invalid_text` (≤ 1000), `invalid_date`, `unknown_revir` |
| `PUT /manage/announcements/{id}` | totéž | `{ announcement }`; `404` |
| `DELETE /manage/announcements/{id}` | – | `{ deleted: true }` |

**Sezony** – místenky lze kupovat jen na dny uvnitř některé sezony revíru nebo celé MO (`409 out_of_season`). **Revír bez sezony je zavřený.** Předčasné uzavření = změna `closesOn`.

**Spuštění služby** – čerstvá instalace je zavřená: `GET /config` má `service.launched: false`, všechny dny jsou `out_of_season` s důvodem „Sezona zatím nebyla otevřena“, `POST /auth/register` vrací `409 service_not_launched` a přihlásit se (heslem, odkazem, obnovou hesla, ověřením e-mailu) může jen správce nebo admin – rybáři `409 service_not_launched`, žádosti o odkaz jim nic nepošlou. Službu spustí **ruční otevření první sezony** (`POST /manage/seasons`), které vyžaduje nastavené e-maily (`ready` v E-mailových klientech), jinak `409 email_not_ready`. Spuštění je trvalé (meta `service_launched_at`, audit `service_launched`); pozdější smazání sezon jen zavře prodej. Instalace z verze < 16, které už měly místenky nebo sezony, se při aktualizaci označí jako spuštěné.

| Endpoint | Tělo | Odpověď / chyby |
| --- | --- | --- |
| `GET /manage/seasons` | – | `{ seasons: [{ id, revirId, revirName, name, opensOn, closesOn, state: "upcoming" \| "open" \| "closed" }] }` |
| `POST /manage/seasons`, `PUT /manage/seasons/{id}` | `{ name?, revirId?, opensOn, closesOn? }` (`name` prázdné = „Sezona <rok otevření>“, `closesOn` prázdné = do uzavření) | `201 { season }` / `{ season }`; `400 invalid_name`, `invalid_date`; `409 email_not_ready` (první sezona bez nastavených e-mailů) |
| `POST /manage/seasons/{id}/close` | `{ from }` – uzavřít od data včetně (nejdřív dnes = ihned); posledním dnem lovu je den předtím, vystavené místenky platí dál | `{ season }`; `400 invalid_date`, `404`, `409 already_closing` |
| `DELETE /manage/seasons/{id}` | – | `{ deleted: true }` |

**Mimořádná uzavření** – zablokují nákup na dny `dateFrom`–`dateTo` (`409 revir_closed`, má přednost před sezonou). Držitelé už vystavených neodevzdaných místenek a platných rezervací na tyto dny dostanou e-mail `closure_notice`; vrácení peněz řeší správce ručně.

| Endpoint | Tělo | Odpověď / chyby |
| --- | --- | --- |
| `GET /manage/closures` | – | `{ closures: [{ id, revirId, revirName, dateFrom, dateTo, reason, createdAt }] }` |
| `POST /manage/closures` | `{ dateFrom, dateTo?, revirId?, reason }` (důvod 3–300) | `201 { closure, affectedTickets: [{ code, date, holder, status }] }` |
| `DELETE /manage/closures/{id}` | – | `{ deleted: true }` |

**Místenky, platby a poukazy**

**Stránkování seznamů správy:** `?limit=&offset=` (řazení je stálé), odpověď nese `total` = počet všech položek odpovídajících filtru. Bez `limit` se vrátí nejvyšší počet uvedený u seznamu (místenky 100, audit 200). Portál ukazuje 25 položek na stránku; krátké seznamy (sezony, uzavření, zálohy, zprávy, zarybnění, uzávěrky, historie nastavení) načítá celé a stránkuje v prohlížeči.

| Endpoint | Tělo / parametry | Odpověď / chyby |
| --- | --- | --- |
| `GET /manage/tickets` | `?q=&status=&revirId=&from=&to=&limit=100&offset=0` – `q` hledá kód, číslo legitimace, jméno, e-mail, VS; `status` = stav v API, nebo `suspicious` = odevzdané místenky s odlehlým pozorováním; `from`/`to` = den lovu | `{ total, tickets: [{ code, date, revirId, revir, firstName, lastName, memberId, email, status, late, seized, suspicious, priceHalere, amountDueHalere, voucherUsed, catchCount, noCatch, createdAt, paidAt, returnedAt, account }] }`; `400 invalid_status`, `invalid_date` |
| `POST /manage/tickets` | jako `POST /orders` (`revirId`, `subdistrict?`, `date`, `memberId`, `firstName`, `lastName`, `birthDate`, `email`, `voucherCode?`, `declaration: true`) + `payment: "cash" \| "transfer"`, `overCapacity?` | `201` detail jako `GET /manage/tickets/{code}`. Ruční vystavení správcem (pokladna, telefon): stejná pravidla jako nákup (`invalid_date`, `revir_closed`, `member_blocked`, `duplicate_ticket`, poukaz), `overCapacity: true` vědomě překročí kapacitu (jinak `409 sold_out`). `cash` = zaplaceno správci, místenka se vystaví hned (`paid_at`, bez VS, počítá se do tržeb) a rybář dostane `ticket_issued`; `transfer` = objednávka čeká na platbu, rybář dostane `payment_instructions`. Poukaz má přednost (zdarma). Místenka se připojí k účtu se stejným číslem legitimace i e-mailem. `email` může být prázdný jen u `cash` nebo s poukazem (jinak `400 email_required`): rybáři se pak nic neposílá (ani připomínky, uzavření revíru apod.) a odpověď navíc nese `handout: { ticketUrl, returnUrl }` – odkazy s přístupovým tokenem pro lístek k předání (jen v této odpovědi). Úlovky jde odevzdat i s kódem a číslem legitimace. Audit `ticket_created_manually` (`payment`: cash/transfer/voucher, `overCapacity`); detail pak nese `manualSale: { at, by, payment, overCapacity }`. `400 invalid_payment` |
| `GET /manage/tickets.csv` | stejné filtry | `text/csv` UTF-8 s BOM, oddělovač `;` (Excel v češtině); sloupec „Podezřelá“ |
| `GET /manage/tickets/{code}` | – | `{ ticket: <OwnerTicket> + variableSymbol, account, payments: [<Payment>], checks, violations, emails: [{ kind, to, subject, createdAt, sentAt, error }], cancellation, suspicionReview, corrections: [{ at, by, reason, before, after }], correctable, cancellable, manualSale }` – `before`/`after` = `{ noCatch, catches: [{ species, length, weight }] }` |
| `PUT /manage/tickets/{code}/catches` | `{ noCatch, catches: [{ species, length, weight?, weightEstimated? }], reason }` (důvod 3–300) | oprava úlovků odevzdané místenky správcem; úlovky se kontrolují stejně jako při odevzdání (`invalid_catches`, `catches_required`) a znovu vyhodnotí (`warning`, `suspect`, příznak `suspicious` – zrušení se zapíše do `suspicionReview`). Překročení limitů této místenky se přepočítá bez e-mailu správcům a bez automatické blokace. Audit `ticket_catches_corrected` (původní a nové údaje), rybář dostane e-mail `catches_corrected`. Odpověď = detail. `400 invalid_reason`, `no_change`; `409 not_returned`, `anonymized` |
| `POST /manage/tickets/{code}/clear-suspicion` | `{ note? }` (do 300) | detail jako výše; zruší příznak `suspicious` po prověření správcem (důvody `catches[].suspect` zůstávají), detail pak nese `suspicionReview: { at, by, note }`, audit `ticket_suspicion_cleared`. `409 not_suspicious`, `400 invalid_note` |
| `POST /manage/tickets/{code}/cancel` | `{ reason }` (3–300) | detail jako výše; zruší objednávku nebo vystavenou neodevzdanou místenku (i zadrženou), uvolní místo, držitel vystavené dostane e-mail `ticket_cancelled`. Peníze se nevracejí automaticky. `409 not_cancellable` |
| `GET /manage/payments` | `?state=open` (k vyřešení, výchozí) \| `all`, stránkování (max. 500) | `{ total, payments: [<Payment>] }` |
| `POST /manage/payments/{id}/resolve` | `{ action: "assign" \| "refunded" \| "ignored", note?, ticketCode? }` | `{ payment }`. `assign` vystaví místenku k objednávce (`ticketCode`, jinak ta podle VS) bez kontroly částky a kapacity – rozhoduje správce. `400 invalid_action`, `ticket_required`; `409 already_resolved`, `already_paid`, `not_assignable` |
| `GET /manage/vouchers` | stránkování (max. 1000) | `{ total, vouchers: [{ code, revirId, revir, note, createdAt, usedAt, ticketCode, voidedAt, state: "valid" \| "used" \| "voided" }] }` |
| `POST /manage/vouchers` | `{ count: 1–50, revirId?, note? }` | `201 { vouchers }`; `400 invalid_count`, `unknown_revir` |
| `POST /manage/vouchers/{code}/void` | – | `{ voucher }`; zneplatněný poukaz je neplatný (`GET /vouchers` → `valid: false`, objednávka → `400 invalid_voucher`); `409 not_voidable` |

```jsonc
// Payment
{ "id": 12, "provider": "fio", "transactionId": "…", "bookedAt": "…", "amountHalere": 15000, "currency": "CZK", "variableSymbol": "7583019737",
  "counterAccount": "…", "counterName": "…", "message": "…", "result": "amount_mismatch", "note": "očekáváno 20000 haléřů CZK", "createdAt": "…",
  "ticket": { "code": "D4KM3R", "holder": "Eva Štiková" }, "needsAction": true, "resolution": null /* { action, note, at } */ }
```

## Nastavení (B5)

Konfigurace = soubor (`config/organization.json` + pravidla druhů, ve WordPressu výchozí hodnoty pluginu) **+ poslední uložená verze každé části z manažerského portálu**. Každé uložení vytvoří novou verzi celé části s autorem a poznámkou (`settings_versions`); změna platí okamžitě (i pro `GET /config`), před uložením se zkontroluje celá konfigurace. Obnovení starší verze nebo výchozích hodnot ze souboru = uložení kopie jako nové verze, historie se nepřepisuje. Zdroj plateb (`fake` / `fio`) zůstává jen v konfiguraci serveru.

**Token Fio** (automatické párování plateb) zadá admin v Bankovním spojení, nebo je v konfiguraci serveru (Node `FIO_TOKEN`, WordPress `MISTENKA_FIO_TOKEN` – má přednost a v portálu nejde změnit). Token z portálu je v provozní databázi jen zašifrovaný (AES-256-GCM, klíč `MISTENKA_SECRET_KEY`, jinak `secret.key` v datové složce), server ho nikdy nevrací a testovací databáze ho nedostane. Platí ihned (čte se při každém stažení plateb); bez tokenu se platby nestahují.

| Endpoint | Tělo | Odpověď |
| --- | --- | --- |
| `GET /manage/settings/fio-token` | – | `{ configured, source: "env" \| "portal" \| null, updatedAt, updatedBy, unreadable?, provider, test }` (jen admin) – token té databáze, která běží: v testovacím režimu token testu (`test: { payments, sameAsProduction }`), jinak provozní (`test: null`) |
| `PUT /manage/settings/fio-token` | `{ token, otp }` (prázdný `token` = smazat) | stav jako `GET`; kód 2FA (`401 otp_required` / `invalid_otp`), `400 invalid_fio_token` (20–128 písmen a číslic), `409 fio_token_env` (jen provoz), `409 fio_token_same` (stejný token jako druhá strana – provoz / test); audit `fio_token_changed` / `fio_token_removed` (cíl `fio_token` / `fio_token_test`), e-mail adminům `payment_settings_changed` |
| `GET /manage/settings/github` | – | `{ configured, source: "env" \| "portal" \| null, repo, repoFromEnv, hasToken, unreadable, updatedAt, updatedBy }` (jen admin; napojení hlášení chyb na GitHub, token se nevrací) |
| `PUT /manage/settings/github` | `{ repo, token?, otp }` nebo `{ remove: true, otp }` | stav jako `GET`; bez `token` jen změna repozitáře k uloženému tokenu; kód 2FA, `400 invalid_github_repo` / `invalid_github_token`, `409 github_token_env`; audit `github_token_changed` / `github_token_removed`. Token zašifrovaný v provozní databázi (meta `github`), platí i v testovacím režimu |
| `POST /manage/settings/github/verify` | – | `{ ok, message }` – přístup k repozitáři a zapnuté issues (nic nezakládá) |
| `POST /manage/settings/fio-token/verify` | – | `{ ok, account?, matchesAccount?, message }` – dotaz na pohyby za dnešek (endpoint `periods`, neposouvá zarážku `last`); porovná účet tokenu s Bankovním spojením téže databáze (provoz / testovací režim) |

| Část (`scope`) | Obsah | Kdo |
| --- | --- | --- |
| `organization` | `{ organization (vč. contact), returnPolicy: { lateReturnDays }, salesPolicy: { bookingDaysAhead }, publicCheck, limitPolicy, penaltyPolicy, privacy }` (e-maily ne – viz E-mailoví klienti) | správce, admin |
| `payment` | `{ accountNumber, bankCode, recipientName, reservationMinutes, messagePrefix }` – po změně dostanou všichni admini e-mail `payment_settings_changed`; v portálu **Admin → Bankovní spojení** (podsekce Platební brána je zatím jen připravená, nepodporováno) | **jen admin** |
| `revir:<id>` | revír bez `id` a odvozených `fishRules` (cena, kapacita, podrevíry, doba lovu, texty, pravidla, `speciesOverrides`, …) | správce, admin |
| `species:<odkaz>` | dokument pravidel druhů (druhy, míry, hájení, `dailyLimits`, `periodLimits`) | správce, admin |
| `map:<id revíru>` | mapa revíru: GeoJSON `FeatureCollection` + `view` (kreslí ji editor v portálu – Revíry → Mapy revírů; `preview` starších verzí se zahodí); výchozí hodnoty ze souboru mapy revíru | správce, admin |

| Endpoint 🛠 | Tělo | Odpověď / chyby |
| --- | --- | --- |
| `GET /manage/settings` | – | `{ organization: { data, version, source: "file" \| "database", updatedAt, updatedBy }, payment: { data, iban, provider, … }, reviry: [{ id, data, … }], species: [{ ref, data, … }], maps: [{ revirId, data, hasFile, … }], canEditPayment }` |
| `PUT /manage/settings/organization` | `{ data, note? }` | `{ scope, version, settings }`; `400 invalid_settings` (zpráva říká co je špatně) |
| `PUT /manage/settings/payment` | `{ data, note? }` | totéž; `403 forbidden_role` pro správce |
| `POST /manage/settings/reviry` | `{ id, data, note? }` | `201`; nový revír (id `a-z0-9-`, nelze změnit); `409 revir_exists` |
| `PUT /manage/settings/reviry/{id}` | `{ data, note? }` | `200`; `404` |
| `PUT /manage/settings/species` | `{ ref, data, note? }` | `200`; `404` |
| `PUT /manage/settings/maps/{revirId}` | `{ data, note? }` (do 3 MB) | `200`; `404` neznámý revír; `400 invalid_settings` (neplatný GeoJSON, druh, souřadnice, pohled) |
| `GET /manage/settings/history?scope=` | – | `{ scope, versions: [{ version, note, createdAt, createdBy }], hasFile }` |
| `GET /manage/settings/versions/{id}` | – | `{ scope, version, data, createdAt }` |
| `POST /manage/settings/versions/{id}/restore` | – | jako uložení |
| `POST /manage/settings/reset` | `{ scope }` | výchozí hodnoty ze souboru jako nová verze |
| `GET /manage/settings/export?parts=organization,payment,reviry,species,maps` (jen admin) | – | balíček `{ format: "mistenka-settings", formatVersion: 1, exportedAt, organization, parts, data: { organization?, payment?, reviry?: [{ id, … }], species?: { ref: … }, maps?: { revirId: … } } }`; bez `parts` vše. Token Fio ani e-mailové účty v něm nejsou |
| `POST /manage/settings/import` (jen admin) | `{ package, parts?, note?, dryRun? }` | vybrané části balíčku se porovnají s platným nastavením; nové a změněné se uloží najednou jako nové verze (celá konfigurace se předem zkontroluje, nic se nemaže). → `{ dryRun, parts, changes: [{ scope, status: new\|changed\|same\|skipped }], imported }`; `skipped` = mapa k revíru, který tu není. Chyby: `invalid_import`, `invalid_parts`, `invalid_settings` |

Odevzdaná místenka si ukládá verzi pravidel, podle které byla zkontrolována (`rulesVersion`, např. `crs-smas-mp-2026-2027@v12` nebo `…@soubor`; vidí ji správce v detailu místenky). Cena se ukládá k objednávce, změna ceny platí jen pro nové objednávky.

## Zarybnění a přehledy (B6)

Pro `manager`/`admin` (🛠).

**Zarybnění** – skutečné nasazení (`planned: false`) i plán (`planned: true`, datum = předpoklad). Realizace plánu = úprava záznamu na `planned: false` se skutečnými údaji. Druh se převede na kanonický název podle pravidel revíru (neznámý se přijme, jak je zadán).

| Endpoint | Tělo / parametry | Odpověď / chyby |
| --- | --- | --- |
| `GET /manage/stocking` | `?year=&revirId=&planned=0\|1` | `{ stocking: [{ id, revirId, revir, subdistrict, date, planned, speciesId, species, ageClass, kg, pieces, avgLengthCm, avgWeightKg, costHalere, supplier, note, … }], ageClasses, newsletter: { subscribers } }` – `subscribers` = účty s ověřeným e-mailem a zapnutým odběrem novinek |
| `POST /manage/stocking`, `PUT /manage/stocking/{id}` | `{ revirId, date, species, subdistrict?, ageClass?, kg?, pieces?, avgLengthCm?, costCzk?, supplier?, note?, planned? }` (kg nebo kusy povinné; `avgLengthCm` = průměrná délka nasazené ryby 1–300 cm, zaokrouhlí se na 0,1, prázdné = neznámo; průměrná hmotnost kusu `avgWeightKg` se nezadává – je to `kg / pieces` na 3 místa, bez obojího `null`; `ageClass` volný text do 30 znaků, nabídka `ageClasses`: plůdek, věk `0`–`4` obecně pro všechny druhy, tržní, generační, jiné – starý zápis `K0`–`K4` se převede na číslo) | `201 { stocking }` / `{ stocking }`; `400 unknown_revir`, `invalid_date`, `invalid_species`, `invalid_amount`, `invalid_number`, `invalid_subdistrict` |
**Informování rybářů o sezoně a uzavření** (`seasonPolicy.notifyAnglers` v nastavení organizace, výchozí `false`, portál → Sezona a uzavření): plánovaná úloha `seasonNews` pošle odběratelům novinek jeden e-mail `season_news` se všemi novými událostmi – **otevření sezony** (v den otevření, nejvýš 7 dní zpět), **předčasné uzavření** (`POST /manage/seasons/{id}/close`, hned s posledním dnem lovu), **konec sezony** (den po `closesOn`, pokud se uzavření neoznámilo dřív), **mimořádné uzavření** (`POST /manage/closures`, jen když ještě neskončilo) a **zrušení už oznámeného mimořádného uzavření** (`DELETE /manage/closures/{id}`). Vždy až 15 minut po uložení (smazané dřív se neoznámí); každá událost jen jednou. Při vypnutém informování se události označí jako vyřízené a po zapnutí se nerozesílají; sezony otevřené před verzí s oznámeními se neoznamují. Odeslání se zapíše do auditu (`season_news_sent`). Výstraha `seasons` v `GET /manage/health`, když je informování zapnuté a skupina Newsletter nemá odesílatele.

**Informování rybářů o zarybnění** (`stockingPolicy.notifyAnglers` v nastavení organizace, výchozí `false`, portál → Zarybnění): uložené skutečné nasazení (ne plán) s datem nejvýš 14 dní zpět čeká na oznámení. Plánovaná úloha `stockingNews` ho pošle **15 minut po posledním uložení** (do té doby jde zápis opravit nebo smazat) – všechna čekající nasazení jedním e-mailem `stocking_news` každému odběrateli (revír, podrevír, datum, druh, kategorie, množství; bez ceny, dodavatele a poznámky; odkaz na odhlášení). Každé nasazení se oznámí jen jednou, pozdější úprava už nic neposílá. Po vypnutí se čekající oznámení zahodí. Odeslání se zapíše do auditu (`stocking_news_sent`).

| `DELETE /manage/stocking/{id}` | – | `{ deleted: true }` |
| `GET /manage/stocking/budget?year=` | – | `{ year, budgets: [{ revirId, revir, amountHalere, note, spentHalere, plannedHalere, total }] }` – poslední řádek `total: true` (`revirId: null`) je součet revírů |
| `PUT /manage/stocking/budget` | `{ year, revirId, amountCzk (null = smazat), note? }` – jen pro revír (`400 unknown_revir` bez revíru) | jako GET |

**Přehledy** – `GET /manage/stats?seasonId=` (přehled **za sezonu**: období od otevření do uzavření, neuzavřená do dneška, revír podle sezony; neznámá → `404`), nebo `GET /manage/stats?from=&to=&revirId=` (vlastní období, klidně přes více sezon; den lovu / den zarybnění v období). Odpověď vždy říká, z jaké sezony je: `season` (sezona přehledu, nebo `null` u vlastního období) a `seasons` (všechny sezony, do kterých období zasahuje: `[{ id, name, revirId, revir, opensOn, closesOn }]`). `groups` = úlovky a bilance po podrevírech (`[{ revirId, revir, subdistrict, label, catches: { total, weightKg, bySpecies }, balance }]`, `subdistrict: null` = celý revír), prázdné, když žádné úlovky ani zarybnění podrevír nemají. `bySubdistrict` = tržby po podrevírech (v portálu tabulka „Tržby“):

```jsonc
{ "from": "2026-01-01", "to": "2026-12-31", "revirId": null, "revir": "Všechny revíry", "generatedAt": "…",
  "summary": { "sold": 120, "returned": 110, "returnedLate": 6, "noCatch": 40, "awaitingReturn": 2, "returnDeadline": "2026-12-07", "unreturned": 2, "upcoming": 6, "seized": 1,
               "cancelled": 2 /* zaplacené a zrušené */, "vouchers": 3, "revenueHalere": 2340000, "anglers": 61,
               "pressure": 1.08, "pressureDays": 92 /* rybářský tlak vůči obvyklému: průměr denních tlaků období, dny s hodnotou */ },
  "catches": { "total": 95, "weightKg": 180.4, "bySpecies": [{ "species": "kapr obecný", "count": 50, "weightKg": 140.2, "weighed": 44, "estimated": 30, "avgLength": 52.1, "maxLength": 69 }] },
  "stocking": { "costHalere": 2120000, "bySpecies": [{ "species": "kapr obecný", "pieces": 300, "kg": 150, "costHalere": 1800000 }] },
  "balance": [{ "species": "kapr obecný", "caughtCount": 50, "caughtKg": 140.2, "stockedPieces": 300, "stockedKg": 150, "balanceKg": 9.8 }],   // uloveno vs. nasazeno
  "byMonth": [{ "month": "2026-11", "tickets": 4, "catches": 5, "revenueHalere": 80000, "stockingHalere": 2120000 }],
  "bySubdistrict": [{ "revirId": "petruvka-1a", "revir": "Petrůvka 1 A", "number": "1", "label": "1 – Petr 1", "tickets": 4, "revenueHalere": 80000, "catches": 5 }] }   // jen místenky na podrevír
```

Hmotnost úlovků se sčítá jen z vyplněných nebo dopočtených hodnot (`weighed` z `count`). Neodevzdané místenky po dni lovu se dělí: `awaitingReturn` = lhůta pro odevzdání ještě běží (lze je odevzdat nejpozději `returnDeadline`, poslední den nejzazší lhůty; jinak `null`), `unreturned` = uzavřené po lhůtě jako neodevzdané. `upcoming` = den lovu dnes nebo později. Platí `sold = returned + awaitingReturn + unreturned + upcoming`. Dokud je `awaitingReturn > 0`, statistika není konečná (portál to u přehledu i uložené uzávěrky upozorní).

**Statistiky v čase** (portál → Hospodaření → Statistiky a predikce → Statistika) – `GET /manage/stats/timeline?from=&to=&revirId=&species=&window=`. Body jsou **vždy po dnech** období `from`–`to` (bez nich celá historie: od první vystavené místenky nebo skutečného zarybnění revíru do dneška, případně do posledního prodaného dne; nejvýš 10 let, jinak `400 invalid_date`). `window` je okenní funkce – za jakou dobu se hodnota každého dne počítá:

- `day` (výchozí) – jen ten den,
- `month` – klouzavých 30 dní do toho dne (u prvních dnů období sahá před něj),
- `total` – od začátku historie (kumulativně).

Sezonu (nebo jiné období) určuje `from`/`to`, ne okno. Neznámé okno = `day`.

Součty (místenky, úlovky, hmotnost …) se přes okno sčítají; podíly a průměry jsou vážené přes celé okno. `species` = kanonický název druhu (nabídka `speciesList`): filtruje úlovky, úspěšnost i zarybnění; místenky a tlak ne. `totals` = souhrn za celé období bez okna. `history` = `{ from, to }` rozsah dat revíru bez ohledu na `from`/`to` (od první místenky nebo zarybnění do dneška, případně posledního prodaného dne) – portál podle něj omezuje výběr dnů u „Celé historie“. Neznámý revír `400 unknown_revir`.

**Rozložení délek** v okně (body i `totals`): `minLength`, `maxLength`, kvartily `q1Length`, `q3Length` a `medianLength` (lineární interpolace mezi pořadími jako Excel PERCENTIL.INC, zaokrouhleno na 0,1 cm), `avgLength` průměr; bez úlovku `null`. `catchLengths` = jednotlivé úlovky zobrazených dnů (rozptyl v grafu), seřazené po dnech a délce; `species` je filtruje.

**Zbývající ryby ze zarybnění** (`remaining`, odhad) jsou stav ke konci dne, okno se na ně nepoužije: pro každý revír a druh se od začátku evidence sečtou nasazené kusy skutečných zarybnění a odečte každý úlovek stejného druhu na stejném revíru; stav jednoho revíru a druhu nikdy neklesne pod 0 – úlovek nad nasazené množství (ryba odjinud) ho nesníží ani se neodečte od pozdějšího zarybnění. Zarybnění bez počtu kusů se nepočítá (`totals.stockingWithoutPieces`). `remainingStocked` = nasazené kusy celkem, `remainingCaught` = z nich ulovené (oboje od začátku evidence). `species` filtruje i tento odhad.

```jsonc
{ "from": "2026-08-01", "to": "2026-08-31", "window": "month", "revirId": null, "revir": "Všechny revíry", "species": null, "generatedAt": "…",
  "points": [{ "date": "2026-08-03", "windowFrom": "2026-07-05", "tickets": 96, "pressure": 1.12, "pressureDays": 30 /* průměr denních tlaků okna */,
               "dayPressure": 1.3, "expectedTickets": 3.1 /* tlak dne a obvyklý počet místenek toho dne (bez okna) */,
               "returned": 90, "withCatch": 55, "successRate": 61.1 /* % odevzdaných s úlovkem */, "catches": 80, "weightKg": 130.4, "weighed": 61, "avgLength": 44.1,
               "minLength": 24, "q1Length": 36.5, "medianLength": 43, "q3Length": 51, "maxLength": 71 /* rozložení délek úlovků v okně */,
               "stockingKg": 0, "stockingPieces": 0, "stockingEvents": 0 /* zarybnění přesně ten den (bez okna) */, "open": true,
               "remaining": 412, "remainingStocked": 540, "remainingCaught": 128 /* zbývající ryby ze zarybnění: stav ke konci dne */,
               "weather": { "tempMax": 24.5, "tempMin": 13.2, "sky": "polojasno", "…": "…" } /* počasí toho dne (bez okna), viz Počasí po dnech; neznámé = null */ }],
  "totals": { "from": "2026-08-01", "to": "2026-08-31", "days": 31, "openDays": 31, "tickets": 120, "pressure": 1.05, "pressureDays": 31, "…": "…", "stockingEvents": 1,
              "remaining": 398, "remainingStocked": 540, "remainingCaught": 142 /* stav k „to“ */, "stockingWithoutPieces": 0,
              "remainingBySpecies": [{ "revirId": "…", "revir": "…", "species": "kapr obecný", "remaining": 260 }] /* stav k „to“ po revírech a druzích, nejvíc nahoře */ },
  "topAnglers": { "mostCatches": [{ "name": "Jan Novák", "angler": "3f9a1c2b7d", "catches": 12, "weightKg": 18.4, "withCatch": 4, "tickets": 6, "catchesPerTicket": 2,
                  "biggest": { "species": "kapr obecný", "length": 71, "weightKg": 6.2, "date": "2026-08-03" } }],
                 "biggestFish": [ /* stejný tvar */ ], "mostEfficient": [ /* stejný tvar */ ], "minTickets": 3 },   // tři žebříčky po 3, viz níže
  "stocking": [{ "date": "2026-08-01", "revirId": "…", "revir": "…", "subdistrict": null, "species": "kapr obecný", "ageClass": "2", "kg": 100, "pieces": 200, "avgLengthCm": 32.5, "avgWeightKg": 0.5 }],   // jen skutečná (ne plán), v období
  "catchLengths": [["2026-08-03", 30], ["2026-08-03", 50], ["2026-08-03", 55]],   // jednotlivé úlovky zobrazených dnů [den, délka cm]
  "speciesList": ["kapr obecný", "lín obecný"] }
```

**Nejúspěšnější rybáři** (`topAnglers`): tři žebříčky po nejvýš 3 rybářích za zobrazené dny (`from`–`to`, revír; `species` filtruje úlovky). `mostCatches` = nejvíc úlovků (při shodě hmotnost, pak nejdelší ryba), `biggestFish` = nejdelší ryba rybáře (`biggest`; při shodě její hmotnost, pak dřívější den), `mostEfficient` = nejvíc úlovků na vystavenou místenku (`catchesPerTicket`), jen rybáři s aspoň `minTickets` (3) místenkami v období, při shodě víc úlovků. Rybář = číslo legitimace; `name` je jméno z jeho poslední místenky v období, `angler` pseudonym jako v exportu CSV (viz níže, propojení s daty). `withCatch` = jeho místenky s úlovkem (zvoleného druhu), `tickets` = všechny jeho vystavené místenky v období a revíru. V žebříčcích jsou jen rybáři s úlovkem; anonymizované místenky se nepočítají.

**Export statistických dat** (pro analýzy a predikční modely, přímým voláním; portál ho nepoužívá – „Data CSV“ ve Statistikách stáhne ZIP (sestavený v prohlížeči, `js/zip.js`) se dvěma CSV z už zobrazených dat: hodnoty grafů po dnech z `timeline` a záznamy o skutečném zarybnění z `GET /manage/stocking`) – `GET /manage/stats/export.csv?kind=&from=&to=&revirId=`, jen správce. Bez `from`/`to` celá historie (u `days` historie každého revíru), nejvýš 10 let; bez `revirId` všechny revíry. Druh ani okno se nepoužijí. Strojový formát: `text/csv` UTF-8 **bez BOM**, oddělovač čárka, desetinná tečka, data ISO, 0/1 místo ano/ne, prázdná buňka = neznámo; soubor `mistenka-<kind>-<from>_<to>[-<revír>].csv` (bez období `…-vse…`). Neznámý `kind` → `400 invalid_kind`.

| `kind` | Řádek | Sloupce |
| --- | --- | --- |
| `days` | den × revír (seřazeno po dnech) | `date, weekday` (1 = pondělí … 7), `revir_id, revir, open, capacity` (místa), `tickets, expected_tickets, pressure` (tlak dne), `returned, with_catch, catches, weight_kg, weighed, avg/min/q1/median/q3/max_length_cm, stocking_kg, stocking_pieces, stocking_events, remaining_fish, remaining_stocked, remaining_caught`, počasí `temp_max_c, temp_min_c, wind_kmh, gusts_kmh, wind_dir_deg, wind_dir, cloud_cover_pct, weather_code, sky, conditions, precipitation_mm, pressure_hpa, sunrise, sunset, daylight_min, weather_final` a `catches_<druh>` pro každý druh s úlovkem (název bez diakritiky, např. `catches_kapr_obecny`) |
| `tickets` | vystavená místenka, bez osobních údajů | `ticket_id, angler` (pseudonym rybáře), `date, weekday, revir_id, subdistrict, purchased_at, lead_days` (dní mezi nákupem a lovem), `voucher, price_czk, returned, returned_at, returned_late, closed_unreturned, no_catch, seized, suspicious, catches, weight_kg, weighed, max_length_cm, species` (druhy oddělené `\|`) |
| `catches` | jednotlivý úlovek | `catch_id, ticket_id, angler, date, weekday, revir_id, subdistrict, species, length_cm, weight_kg, weight_estimated, suspect` |

Hodnoty `days` jsou hodnoty dne (stejné jako body `timeline` s oknem `day`). Úlovky a místenky se spojí přes `ticket_id`, se dny přes `date` + `revir_id`.

**Pseudonym rybáře** (`angler`): prvních 10 hex znaků HMAC-SHA256 čísla členské legitimace s tajnou solí `stats_pseudonym_salt` v tabulce `meta` (vznikne náhodně při prvním exportu, přenáší se zálohou a do testovací databáze). Stejný rybář má stejný kód ve všech exportech, i když kupuje bez účtu; bez soli z kódu číslo legitimace zjistit nejde (8 číslic by jinak šlo vyzkoušet). Anonymizovaná místenka (po lhůtě uchování) má `angler` prázdný. Jde o pseudonymizovaný, ne anonymní údaj (GDPR) – uvedeno v zásadách ochrany osobních údajů.

**Rybářský tlak** (přehledy, statistiky v čase, `/me/community`) = kolikrát víc nebo míň rybářů bylo, než bývá: obsazenost dne (vystavené místenky / místa revírů otevřených ten den – denní kapacita revíru, u podrevírů v prodeji jejich součet; sezona revíru nebo MO, bez mimořádného uzavření; kapacity současné) vydělená obvyklou obsazeností = místenky / místa za **30 dní před dnem** (bez něj), nejdřív od první vystavené místenky (kratší historie = tolik dní, kolik je). 1 = jako obvykle, 1,5 = o polovinu víc; zaokrouhleno na 0,01. Null, když je den zavřený nebo předchozí dny nemají místa či místenky. Obvyklý počet místenek dne = obvyklá obsazenost × místa toho dne. Za okno nebo období = průměr denních tlaků (dny s hodnotou, `pressureDays`). Úspěšnost = odevzdané místenky s aspoň jedním úlovkem (zvoleného druhu) / odevzdané místenky. Hmotnost jen z vyplněných nebo dopočtených hodnot.

**Predikce na 1–3 dny dopředu** (portál → Hospodaření → Statistiky a predikce → záložka Predikce; Node `lib/prediction.js`, WordPress `includes/Prediction.php`). Cíle po dnech a revírech: `pressure` = rybářský tlak dne vůči obvyklému, `cpue` = úlovky na odevzdanou místenku, `length` = průměrná délka úlovku (cm), `success` = % odevzdaných místenek s úlovkem. Den má výsledek, když je otevřený, už skončil a je odevzdaná aspoň ¾ místenek (tlak: otevřený a skončený). **Šance na úlovek** (`successFused`) = fúze přímého modelu úspěšnosti a odhadu z předpovězených úlovků `100 × (1 − e^(−cpue))`; váha přímého odhadu `directWeight` = 1/MAE ÷ (1/MAE přímého + 1/MAE z úlovků) z backtestu, po horizontech.

Features vzorku (den predikce O = dnes, cílový den T = O + h, h = 1–3): `h`; poslední výsledek cíle a jeho EWMA (α = 0,5) ze dnů před O; víkend T; kolikátý den v kuse je revír v T otevřený (log); podíl zbývajících ryb z nasazení za **posledních 90 dní** a jejich počet (log) ke konci dne před O (pro každý druh kusy skutečných zarybnění v okně minus úlovky toho druhu od prvního nasazení v okně, nejméně 0; bez nasazení v okně podíl 0, revír bez zarybnění = chybějící hodnota – starší nasazení se nepočítají, takže hodnota s léty neklesá; zbývající ryby ve Statistikách se dál počítají od začátku evidence); dny od posledního zarybnění do T (nejvýš 365) a nasazené kusy za týden do T (log) a **puls zarybnění** v T (log; kusy každého zarybnění ≤ T vážené stářím: den nasazení a den po něm 1, pak exponenciální pokles s poločasem 3 dny, nejvýš 60 dní; součet na jedno místo denní kapacity revíru) – do dneška skutečná zarybnění, u budoucích dnů **plánovaná**; **lovné dny** (dny s aspoň jednou vystavenou místenkou) a **rybáři** (vystavené místenky) od posledního zarybnění (≤ T) do konce dne před O (log, ze všech místenek revíru, i před začátkem trénovaného rozsahu; zarybnění po O − 1, např. plánované = 0; revír bez zarybnění = chybějící hodnota) – ryby ubývají lovem, ne kalendářem; místenky na T vystavené do konce dne O (log) a jejich podíl z obvyklého počtu; počasí T (průměr teploty den/noc, její změna proti předchozímu dni, tlak vzduchu a jeho změna, vítr, srážky (log), oblačnost) – u budoucích dnů předpověď z `weather_days`. Chybějící hodnota = průměr z tréninku. Revíry se učí společně. Uložený model se starší sadou features se bere jako nenatrénovaný (nejbližší úloha nebo tlačítko ho přetrénuje se stejným začátkem rozsahu).

Modely (pro každý cíl zvlášť): `mean` (vážený průměr), `last` (poslední výsledek), `ewma`, `lr1` a `lr10` (ridge regrese na standardizovaných features, λ = 1 / 10), `tree` (regresní strom hloubky 2, list aspoň 3 vzorky, dělení po šestnáctinách hodnot), `gb` (15 pařezů, krok 0,15, od průměru), `lrtree` (LR λ=10 + strom hloubky 2 na reziduích × 0,5), `lrgb` (LR λ=10 + 8 pařezů na reziduích) a `ensemble` = multimodel, vážený průměr všech s váhou 1/MAE z backtestu po horizontech. **Po zarybnění** (cílový den do 2 dnů po skutečném nebo plánovaném zarybnění, `fresh`) má multimodel vlastní váhy `weightsFresh`: jen modely, které zarybnění vidí (laťky `mean`, `last`, `ewma` mají váhu 0), 1/MAE z backtestu na čerstvě zarybněných dnech, když jich horizont má aspoň 3, jinak z MAE na všech dnech. Stejné pravidlo platí v backtestu multimodelu i ve fúzi úspěšnosti. Citlivost na zarybnění ověřuje simulace `test/prediction.sim.test.js` (jen Node, součást `npm test`): syntetický revír s exponenciálním efektem zarybnění, plánované zarybnění musí zvednout předpověď úlovků a šance hned v den nasazení a další dny klesat. Váhy vzorků: tlak 1, úlovky a úspěšnost √odevzdaných místenek, délka √úlovků. **Backtest** (rolling origin): pro posledních nejvýš 24 dnů predikce O se modely naučí na vzorcích s T < O (nejvýš 720 nejnovějších) a předpoví vzorky s počátkem O; potřeba aspoň 4 dny s výsledkem před O. `quality` = MAE (celkem a po horizontech, `n` = počet předpovědí) a `skill` = 1 − MAE / MAE modelu `last`. Pás `low`–`high` předpovědi = hodnota ± MAE modelu pro daný horizont. Počasí je v backtestu skutečné (ostrá předpověď počasí přidá svou chybu).

**Trénink**: uloží se do `meta.prediction_model` (JSON: parametry modelů, kvalita, váhy) a zapíše do auditu (`prediction_trained`). Ručně `POST /manage/prediction/train`, automaticky plánovaná úloha `prediction` podle periody: přetrénuje se **stejným začátkem rozsahu** (`from`) a daty do včerejška (`mode: "auto"`); bez modelu zkusí první trénink nejvýš jednou denně (`meta.prediction_checked_at`). Trénink potřebuje aspoň 5 dní s výsledkem.

**Nastavení** (`meta.prediction_settings`, výchozí `{ enabled: true, period: "week" }`, změna do auditu `prediction_settings_set`): `enabled: false` = predikce vypnutá – `GET` vrátí jen `{ enabled: false, status, models, … }` bez předpovědí, trénink `400 prediction_disabled`, úloha nic nedělá; uložený model zůstane. `period` = automatické doučení: `manual` (jen ručně), `week` (7 dní po posledním tréninku), `month` (30 dní), `season` (při otevření nové sezony – trénink starší než začátek poslední otevřené sezony; `nextAuto` = nejbližší otevření sezony po tréninku, jinak `null`).

| Endpoint | Tělo | Odpověď |
| --- | --- | --- |
| `GET /manage/prediction?revirId=` | – (bez revíru první revír) | `{ enabled: true, revirId, revir, today, status, models: [{ id, label, kind: ensemble\|baseline\|linear\|tree\|hybrid }], quality: { <model>: { pressure, cpue, length, success, successFused: { n, mae, byH: [{ n, mae }], skill } } }, weights: { <cíl>: [{ <model>: váha }] /* po horizontech */ } \| null, weightsFresh: /* totéž pro dny po zarybnění, laťky 0 */ \| null, history: [{ date, open, tickets, returned, pressure, cpue, length, success, weather }] /* 21 dní do dneška, null = bez výsledku */, stocking: [{ date, species, pieces, kg, planned }], stockLeft: { stocked, left } \| null /* nasazeno a zbývá z nasazení za 90 dní ke včerejšku */, days: [{ date, h, open, presold, expectedTickets, weather, stocking, sinceStocking: { date, planned, days, fishedDays, anglers } \| null /* poslední zarybnění ≤ den; lovné dny a rybáři do včerejška */, stockPulse /* puls zarybnění na místo kapacity */, fresh /* do 2 dnů po zarybnění: multimodel s weightsFresh */ }], forecasts: { <model>: [{ date, h, pressure, cpue, length, success: { value, low, high }, tickets /* ≈ rybářů = tlak × obvyklý počet */, successFused: { value, low, high, direct, fromCatches, directWeight } } \| null /* zavřený den */] } }`; `400 unknown_revir` |
| `PUT /manage/prediction/settings` | `{ enabled?, period?: manual\|week\|month\|season }` | `{ settings: { enabled, period }, status }`; `400 invalid_settings`, `invalid_period` |
| `POST /manage/prediction/train` | `{ from?, to? }` (bez obou = celá historie, `mode: "full"`; jinak `"range"`, konec nejvýš včera) | `{ status: { trainedAt, mode: auto\|full\|range, from, to, dataFrom, dataTo, nextAuto /* null = ručně nebo vypnuto */, days /* dny s výsledkem */, samples: { <cíl>: n }, folds: { <cíl>: n }, minDays, settings: { enabled, period } } }`; `400 invalid_date`, `not_enough_data`, `prediction_disabled` |

Bez natrénovaného modelu má `status` jen `{ trainedAt: null, minDays, settings }`, `quality` je prázdné a předpovědi `null`. Jen správce.

**Uzávěrky** – uložená statistika za období. Automatická (`kind: "season"`) vznikne plánovanou úlohou (jednou) až po lhůtě pro odevzdání posledního dne sezony – den po `closesOn + lateReturnDays`, takže je konečná se všemi odevzdanými úlovky; příjemci upozornění dostanou e-mail `season_report` a vznikne trvalá záloha; ruční (`kind: "manual"`) za libovolné období.

| Endpoint | Tělo | Odpověď |
| --- | --- | --- |
| `GET /manage/reports` | – | `{ reports: [{ id, name, kind, seasonId, season (název sezony nebo null), revirId, revir, from, to, createdAt }] }` |
| `POST /manage/reports` | `{ seasonId, name? }` (uzávěrka za sezonu, výchozí název „Uzávěrka – <sezona>“), nebo `{ from, to, revirId?, name? }` (vlastní období) | `201` uzávěrka s `data` (tvar jako `/manage/stats`); `404` neznámá sezona |
| `GET /manage/reports/{id}` | – | uzávěrka s `data` |

## Zálohy a audit (B7)

Jen `admin` (jinak `403 forbidden_role`; bez 2FA `403 mfa_required`).

- **Denní záloha** během sezony (dnes je otevřená některá sezona, nebo žádná sezona není nastavená): plánovaná úloha jednou za den (Praha); drží se **poslední a aktuální** (2), starší se smažou.
- **Po každé uzávěrce sezony** jedna trvalá záloha (`kind: "season"`, poznámka = název uzávěrky).
- **Ruční** záloha admina, trvalá do smazání.
- Node: konzistentní kopie SQLite (`VACUUM INTO`) do `DATA_DIR/backups/`. WordPress: export všech tabulek pluginu (konzistentní snímek) jako JSON komprimovaný gzipem (`*.json.gz`) do datové složky mimo veřejný přístup (`MISTENKA_DATA_DIR`, výchozí `wp-content/mistenka-data` s `.htaccess` deny), stejná pravidla.
- **Obnova z portálu** (`POST /manage/backups/{id}/restore` `{ confirm: "OBNOVIT", otp }`): znovu se ověří kód 2FA (`401 otp_required` / `invalid_otp`), bez potvrzení `400 confirm_required`, poškozená záloha `409 backup_corrupt`. Nejdřív vznikne pojistná záloha (`kind: "pre-restore"`), záloha se převede na aktuální schéma a data se přepíší v jedné transakci; nepřepisují se přihlášení (`sessions`), seznam záloh a technická metadata. Nastavení se znovu načte. Odpověď `{ restored, file, safetyBackup, rows }`.
- **Automatická obnova při startu** (jen Node/SQLite; MySQL ve WordPressu hlídá hosting): pokud kontrola integrity databáze selže, server ji odloží do `DATA_DIR/corrupt/`, nahradí nejnovější platnou zálohou, zapíše do auditu (`database_auto_restored`) a pošle všem adminům e-mail `database_auto_restored`. Bez platné zálohy server nenastartuje.

| Endpoint | Tělo | Odpověď |
| --- | --- | --- |
| `GET /manage/backups` | – | `{ backups: [{ id, kind: "daily" \| "season" \| "manual", file, sizeBytes, note, reportId, createdAt, exists }], dailyKeep: 2, totalBytes }` |
| `POST /manage/backups` | `{ note? }` | `201 { backup }` |
| `GET /manage/backups/{id}/download` | – | soubor zálohy (Node `application/vnd.sqlite3`, WordPress `application/gzip`) |
| `DELETE /manage/backups/{id}` | – | `{ deleted: true }` |
| `GET /manage/health` (správce) | – | `{ issues: [{ section, message }], version }` – `version` = verze aplikace (zobrazuje se pod menu portálu, ve veřejné konfiguraci není); výstrahy v menu portálu (červený vykřičník u sekce): `seasons` (žádná otevřená ani naplánovaná sezona); `stocking` (informování rybářů o zarybnění zapnuté, ale skupina Newsletter nemá odesílatele); jen admin: `email` (chybí odesílatelé / příjemci upozornění; Newsletter jen při zapnutém informování), `bank` (Bankovní spojení databáze, která běží: nevyplněný účet – samé nuly; platby přes Fio bez tokenu – v testu s ostrými platbami bez tokenu testu; nečitelný token), `bugs` (token GitHubu nejde přečíst) |
| `GET /manage/audit?limit=200&action=` | stránkování (max. 1000) | `{ total, events: [{ id, at, action, actor, targetType, targetId, detail }] }` – změny rolí, nastavení, plateb, zadržení, blokace, zálohy … |

## Ochrana osobních údajů (GDPR)

- Stránka `privacy.html` – obecné zásady pro místní organizaci rybářského svazu; správce, kontakt a lhůty se doplní z konfigurace (`GET /config` → `organization.address`, `organization.ico`, `privacy`).
- `privacy` v nastavení organizace (`organization` scope): `{ contactEmail, ticketYears: 3, accountingYears: 10, emailDays: 90, auditYears: 5, backupYears: 3 }`.
- Plánovaná úloha jednou denně:
  - místenky z let `<= aktuální rok − ticketYears − 1` → anonymizace údajů držitele (jméno, e-mail, datum narození, číslo legitimace, vazba na účet, důvody zadržení/zrušení), smazání tokenů a obsahu jejich e-mailů; úlovky, ceny a VS zůstávají (`anonymized_at`),
  - ukončené blokace starší než lhůta místenek → smazat,
  - bankovní transakce starší než `accountingYears` → odstranit účet, jméno a zprávu plátce,
  - odeslané e-maily starší než `emailDays` → smazat,
  - audit starší než `auditYears` → smazat,
  - zálohy (všechny druhy) starší než `backupYears` → smazat.
- Registrace: pole `consent: true` znamená potvrzení, že se uživatel seznámil se zásadami (právní základ účtu je smlouva, ne souhlas).

## Porybný (B2)

Veřejná kontrola (`GET /tickets/{code}`) zůstává pro každého. Přihlášený uživatel s rolí `warden` navíc (jinak `401 unauthorized` / `403 forbidden_role`; admin bez 2FA `403 mfa_required`):

### `GET /warden/tickets/{code}`
Plná kontrola. Každé otevření se zapíše do záznamu kontrol (`ticket_checks`: porybný, čas, stav); opakované otevření stejným porybným do 10 minut se nezapisuje znovu. Nevystavená místenka → `409 not_issued`.

```jsonc
// WardenTicket = PublicTicket bez "holder" +
{ "firstName": "Jan", "lastName": "Novák", "birthDate": "1980-05-15", "memberId": "12345678",
  "returnedAt": null, "noCatch": false, "catches": [],
  "seizable": true,                       // jen stav active
  "memberRoles": ["member", "warden"],    // funkce držitele: role jeho účtu (podle účtu místenky nebo čísla legitimace), bez účtu ["member"]
  "seizure": null,                        // { at, reason, place, wardenName }
  "checks": [{ "wardenName": "Petr Strážný", "at": "…", "status": "active" }],   // nejnovější první, max. 20
  "memberHistory": {                      // vystavené místenky téhož čísla legitimace v týdnu (po–ne) a měsíci dne lovu; null = vypnuto (checkPolicy.memberHistory, výchozí false, Rybáři → Kontroly)
    "week": { "from": "2026-06-08", "to": "2026-06-14" }, "month": { "from": "2026-06-01", "to": "2026-06-30" },
    "tickets": [{ "code": "…", "date": "…", "revir": "Petrůvka 1 A", "status": "active", "current": true, "inWeek": true, "inMonth": true, "noCatch": false, "catches": [] }]
  } }
```

### `POST /warden/tickets/{code}/seize`
Tělo `{ reason, place? }` (důvod 3–500 znaků, místo do 200). Zadržet lze jen stav `active` (`409 not_seizable`), jednou (`409 already_seized`). Lov okamžitě končí, stav `seized`. Držitel dostane e-mail `ticket_seized` s odkazem na odevzdání, správci upozornění `seizure_notice` (příjemci upozornění z Emailoví klienti). Zapíše se do záznamu kontrol a auditu. Odpověď: `<WardenTicket>`. Chyby: `400 invalid_reason`, `invalid_place`.

Připomínka odevzdání chodí i zadrženým místenkám (po skončení dne lovu).

## Tvary odpovědí

```jsonc
// PublicTicket – minimum údajů
{
  "code": "S7K4P2",
  "revir": { "id": "petruvka-1a", "name": "Petrůvka 1 A", "number": "471 115" },
  "date": "2026-11-17",
  "status": "active",
  "late": false,
  "holder": { "name": "Jan Novák", "memberId": "••••5678" }, // null, dokud není vystavena
  "validFrom": "2026-11-16T23:00:00.000Z",
  "validTo": "2026-11-17T23:00:00.000Z"
}

// OwnerTicket = PublicTicket bez "holder" + údaje držitele
{
  "firstName": "Jan", "lastName": "Novák", "birthDate": "1980-05-15", "email": "jan@example.cz", "memberId": "12345678",
  "priceHalere": 20000, "amountDueHalere": 20000, "voucherUsed": false,
  "createdAt": "…", "issuedAt": "…", "returnedAt": null,
  "noCatch": false, "suspicious": false, "returnable": true, "returnDeadline": "2026-11-24T23:00:00.000Z", "closedAt": null,
  "catches": [{ "species": "kapr", "length": 52, "weight": 2.1, "weightEstimated": true, "warning": null, "suspect": null }],
  "payment": null // u pending_payment:
  // { "iban": "CZ…", "accountNumber": "2401876543/2010", "recipientName": "…", "variableSymbol": "8188232561",
  //   "amountHalere": 20000, "message": "Mistenka S7K4P2 2026-11-17", "reservedUntil": "…",
  //   "spayd": "SPD*1.0*ACC:CZ…*AM:200.00*CC:CZK*X-VS:8188232561*MSG:…*RN:…" }
}
```

Zobrazení jména a počtu viditelných znaků lístku ve veřejné kontrole řídí konfigurace `publicCheck` (`showFullName`, `memberIdVisibleChars`).

## Testovací režim

Jeden balíček pro ostrý i testovací web. V testovacím režimu běží **celý web nad oddělenou testovací databází** (Node `DATA_DIR/test/mistenka.sqlite`, WordPress tabulky `{prefix}mistenka_test_*`; zálohy a e-maily v podsložce `test/` datové složky). Provozní data test nevidí ani nemění: provozní místenky v testu nejsou (ani pro porybného) a testovací místenky po vypnutí v provozu nejsou. Stav přepínače je mimo obě databáze (Node `DATA_DIR/test-mode.json`, WordPress option `mistenka_test_mode`).

- **Testovací databáze** vzniká při prvním zapnutí kopií provozu: nastavení, revíry, mapy, sezony a uzavření, zarybnění, vývěska, e-mailové účty a účty správců (admin, správce, porybný) i s relacemi. Nekopírují se místenky, platby, úlovky, kontroly, poukazy, blokace, uzávěrky, zálohy, hlášení chyb, audit, rybářské účty ani jednorázové odkazy. Při dalším zapnutí se použije znovu (relace správců se doplní z provozu); `POST /manage/test-mode/reset` ji založí znovu.
- **Platby v testu**: `fake` (simulované – `/dev/payments`, tlačítko „Simulovat platbu“) nebo `fio` (ostré). **Bankovní spojení je pro provoz a test úplně oddělené**: v testovacím režimu Bankovní spojení ukazuje a mění jen účet a token testu (zašifrovaný v testovací databázi; nové založení testovací databáze ho smaže), provoz má vlastní a stahuje dál sám. Ostré platby v testu stahuje test sám vlastním tokenem z účtu v testovacím Bankovním spojení (bez tokenu se nic nestáhne); token testu se musí lišit od provozního (`409 fio_token_same`) – Fio vydá každou transakci tokenu jen jednou (endpoint `last`, zarážka patří tokenu). Variabilní symboly: provoz `1000000000–8999999999`, test `9000000000–9999999999`. Stahují-li provoz i test stejný účet (dva tokeny), platbu s VS z rozsahu druhého webu uloží s výsledkem `other_environment` – nepatří mezi nespárované. `fio` jde zapnout jen s tokenem testu (ve vývoji s falešnou bankou provozu má falešnou banku i test).
- Plánované úlohy běží pro provoz vždy, pro test jen při zapnutém režimu. E-maily z testu mají `[TEST]` v předmětu a upozornění v textu, PDF a tisk místenky mají pruh „Testovací verze · neplatí k lovu“, každá stránka pruh „Testovací režim“.
- Zapnutí, vypnutí, změna plateb a nová testovací databáze: jen admin s kódem 2FA (`401 otp_required` / `invalid_otp`); audit v provozní databázi (`test_mode_enabled`, `test_mode_disabled`, `test_mode_payments`, `test_mode_reset`), při zapnutí a vypnutí e-mail všem adminům (`test_mode_changed`, skupina Upozornění správců).
- **Zákaz na ostrém webu**: WordPress volba ve wp-admin (Nastavení → Místenka → Stav; konstanta `MISTENKA_TEST_MODE` má přednost), Node `MISTENKA_TEST_MODE=0` → zapnutí `403 test_mode_locked`, případně už zapnutý režim se ignoruje.
- WordPress po aktualizaci ze starší verze (dřív zvláštní balíček s falešnou bankou) se jednou zeptá v Nastavení → Místenka, jestli jde o ostrý, nebo testovací web; nová instalace je ostrá.

| Endpoint | Tělo | Odpověď |
| --- | --- | --- |
| `GET /manage/test-mode` | – | `{ enabled, payments: "fake" \| "fio", locked, since, by, seededAt, fioAvailable }` |
| `PUT /manage/test-mode` | `{ enabled?, payments?, otp }` | stav jako `GET`; chyby `400 invalid_payments`, `400 fio_unavailable`, `403 test_mode_locked` |
| `POST /manage/test-mode/reset` | `{ otp }` | stav jako `GET` (testovací databáze znovu z provozu) |

## Platby převodem

- Variabilní symbol: náhodné 10místné číslo, unikátní, nikdy se neopakuje (provoz nezačíná 9 – viz Testovací režim). QR platba ve formátu SPAYD; IBAN se počítá z čísla účtu a kódu banky v konfiguraci. Texty v QR jsou bez diakritiky.
- Zdroj plateb (`payment.provider`): `fake` (vývoj; platby se vkládají přes `/dev/payments`) nebo `fio` (Fio API Bankovnictví, endpoint `last`, token jen pro čtení v proměnné prostředí / `wp-config.php`, max. 1 dotaz za 30 s).
- Párování každé příchozí transakce (deduplikace podle ID transakce):

| Výsledek | Kdy | Akce |
| --- | --- | --- |
| `matched` | VS + přesná částka + CZK, objednávka čeká; nebo rezervace vypršela, ale den lovu neuplynul a místo je volné | místenka vystavena, e-mail |
| `amount_mismatch` | VS sedí, částka/měna ne | ruční řešení |
| `duplicate_payment` | objednávka už zaplacená | ruční řešení (vrácení) |
| `late` | zrušená objednávka, nebo vypršelá rezervace bez volného místa / po dni lovu | ruční řešení |
| `unmatched` | VS nepatří žádné objednávce | ruční řešení |
| `ignored` | odchozí platba | – |

## Plánované úlohy

V tomto pořadí; Node je spouští v intervalu, WordPress cron hostingu přes `POST /jobs/run`:

1. vypršení rezervací (`pending_payment` → `payment_expired`),
2. stažení a párování plateb,
3. připomínky odevzdání (jednou, po skončení dne lovu, dokud běží lhůta),
4. uzavření neodevzdaných místenek po lhůtě `lateReturnDays` (stav `closed_unreturned`, bez úlovku) + e-mail držiteli,
5. úklid účtů: smazání neověřených účtů starších 48 h, prošlých relací a odkazů,
6. automatické uzávěrky skončených sezon (+ trvalá záloha),
7. denní záloha během sezony,
8. uchovávání osobních údajů (anonymizace a mazání po lhůtách),
9. počasí revírů (import `config/weather/<revír>.json`, stažení chybějících dnů z Open-Meteo a předpovědi na 3 dny, nejvýš jednou za 3 h),
10. predikce: doučení modelů podle nastavené periody (`prediction`; týdně, měsíčně, při otevření sezony, nebo vůbec),
11. odeslání fronty e-mailů.

`POST /jobs/run` vyžaduje hlavičku `X-Mistenka-Cron-Key` s tajným klíčem z konfigurace serveru; bez něj `404`.

## E-maily

| Druh | Kdy | Odkaz |
| --- | --- | --- |
| `payment_instructions` | nová nezaplacená objednávka | `payment.html?code=…#t=<token>` |
| `ticket_issued` | místenka vystavena | místenka + `return.html?code=…#t=<token>` |
| `return_reminder` | po dni lovu, neodevzdaná, lhůta běží; upozorní na automatické uzavření | `return.html?code=…#t=<token>` |
| `ticket_closed` | místenka uzavřena jako neodevzdaná | kontakt na hospodáře |
| `account_verify` | registrace, přihlášení neověřeného účtu | `account.html#verify=<token>` |
| `account_exists` | registrace s e-mailem existujícího ověřeného účtu | `account.html` |
| `magic_link` | žádost o přihlášení bez hesla | `account.html#login=<token>` |
| `password_reset` | žádost o obnovu hesla | `account.html#reset=<token>` |
| `email_change` | změna e-mailu v profilu (jde na novou adresu) | `account.html#email=<token>` |
| `ticket_seized` | porybný zadržel místenku | `return.html?code=…#t=<token>` |
| `seizure_notice` | totéž, příjemcům upozornění správcům | `status.html?code=…` |
| `limit_exceeded` | odevzdání s překročeným limitem, příjemcům upozornění správcům | `status.html?code=…` |
| `member_blocked` | automatická blokace po opakovaném porušení limitů (držiteli) | – |
| `ticket_cancelled` | správce zrušil vystavenou místenku | – |
| `catches_corrected` | správce opravil úlovky odevzdané místenky (důvod, původně → nově) | – |
| `season_report` | automatická uzávěrka po skončení sezony, příjemcům upozornění správcům | `manage.html#reports/<id>` |
| `database_auto_restored` | databáze obnovena ze zálohy při startu (všem adminům) | – |
| `payment_settings_changed` | admin změnil platební údaje (všem adminům) | – |
| `closure_notice` | mimořádné uzavření revíru na den místenky | `status.html?code=…` |
| `staff_invite` | admin pozval správce/admina | `account.html#invite=<token>` |
| `warden_request` | žádost „Jsem porybný“, příjemcům upozornění správcům | `request.html#t=<token>&a=approve\|reject`, `manage.html#notifications` |
| `warden_request_approved` / `_rejected` | správce žádost vyřídil (žadateli) | – |
| `account_deleted` | smazání účtu | – |
| `recovery_code_used` | použit záložní kód 2FA (kolik zbývá) | `account.html` |

Odesílají se přes frontu (tabulka `email_outbox`, sloupec `sender` = přes který účet odešel; detail místenky ho ukazuje). Odcházejí výhradně přes SMTP účet skupiny (viz E-mailoví klienti); skupina bez odesílatele počká. E-maily vzniklé během požadavku odejdou hned po odeslání odpovědi (WordPress), ostatní plánovanou úlohou. Neúspěšné odeslání se zkusí znovu (WordPress nejvýš jednou za hodinu, e-maily starší 7 dní se už neposílají).

## Vývojové endpointy

Jen pro vývoj a testy. Na produkci musí být nedostupné (`404`).

| Endpoint | Dostupnost | Účel |
| --- | --- | --- |
| `POST /dev/payments` `{ code }` nebo `{ variableSymbol, amountHalere, currency? }` | `payment.provider = fake`, nebo testovací režim se simulovanými platbami (v testu s ostrými platbami jen ve vývojovém režimu přes falešnou banku provozu) | simulace příchozí platby → `{ result }` |
| `POST /dev/clock` `{ now: ISO \| null }` | vývojový režim | posun času serveru (a spuštění úloh) |
| `POST /dev/vouchers` `{ code?, revirId? }` | vývojový režim | vytvoření poukazu |
| `POST /dev/jobs` | vývojový režim | okamžité spuštění plánovaných úloh |
| `POST /dev/users/roles` `{ email, roles }` | vývojový režim | nastavení rolí bez kontroly oprávnění (testy) |
| `POST /dev/setup-token` | vývojový režim, žádný admin | nový token průvodce `{ token }` (testy) |
| `GET /dev/outbox?to=<email>` | vývojový režim | posledních 20 e-mailů pro adresu `{ emails: [{ kind, to, subject, text, createdAt, attachments }] }` (testy čtou odkazy s tokeny; `attachments` = názvy příloh, např. PDF místenky u `ticket_issued`) |

# Ruční test Node verze

Postup pro vyzkoušení celé aplikace před převodem do WordPressu. Automatické testy API (`npm test`) pokrývají pravidla; tady jde o průchod očima uživatele, porybného, správce a admina.

## Příprava

```bash
npm run seed            # ukázkové místenky ve všech stavech (smaže lokální databázi!)
MISTENKA_DEV=1 npm start
```

- `MISTENKA_DEV=1` zapne pomocné funkce: tlačítko **Simulovat příchozí platbu** na stránce platby a vývojové endpointy.
- E-maily se neposílají – najdete je v `data/outbox/` (HTML i text, odkazy z nich fungují).
- Server při startu vypíše **odkaz na průvodce založením admina** (platí 60 minut). Nový odkaz: `npm run user -- setup`.
- Na 2FA potřebujete v mobilu ověřovací aplikaci (Google/Microsoft Authenticator, Aegis…).

## 1. Admin a role
- [ ] Průvodce (`setup.html#…`): údaje, heslo 2×, QR kód do aplikace, kód → admin je přihlášený.
- [ ] Odhlásit, přihlásit heslem + kódem 2FA. Totéž odkazem z e-mailu („Poslat odkaz pro přihlášení“).
- [ ] Portál → Uživatelé a role → Pozvat správce (jiný e-mail) → odkaz z `data/outbox/` → nastavení hesla.

## 2. Rybář (uživatelský portál)
- [ ] Bez účtu: koupit místenku → QR platba → Simulovat platbu → místenka, PDF, e-mail.
- [ ] Registrace (heslo nepovinné, datum narození jako 3.2.1988) → ověřovací odkaz → předvyplněný formulář nákupu.
- [ ] Dřívější nákup se stejným e-mailem a legitimací se po ověření objeví v Můj účet.
- [ ] Odevzdání s úlovky: podměrečná ryba / hájení se odmítne; 3 kapři → upozornění na limit, odevzdání projde.
- [ ] Můj účet: limity týden/měsíc, změna údajů, změna e-mailu (potvrzení), heslo, 2FA, smazání účtu.

## 3. Porybný
- [ ] Správce jmenuje uživatele porybným. Porybný otevře QR / kód místenky → panel „Kontrola porybného“ (plné údaje, místenky člena, limity, záznam kontrol).
- [ ] Zadržení aktivní místenky → stav Zadržená ve veřejné kontrole; e-mail držiteli a správci (`managerEmail`).

## 4. Správce (manažerský portál)
- [ ] Místenky: hledání, filtry, detail, zrušení, export CSV (otevřít v Excelu).
- [ ] Platby: simulace platby se špatnou částkou → fronta → Přiřadit a vystavit / Vráceno.
- [ ] Poukazy: vytvořit, použít při nákupu, zneplatnit.
- [ ] Limity a blokace: ruční blokace → nákup se odmítne; zrušení.
- [ ] Důležité: 3+ zprávy, připnutí, platnost od–do → úvodní stránka (tečky).
- [ ] Sezona a uzavření: sezona od zítřka → dnešek „uzavřeno“; mimořádné uzavření → e-mail držitelům.
- [ ] Nastavení: změna ceny a kapacity revíru → hned na úvodní stránce; historie → Obnovit; ryby a limity (lovná míra).
- [ ] Platby v nastavení: jako správce jen ke čtení; jako admin změna → e-mail všem adminům.
- [ ] Zarybnění: záznam, plán, rozpočet; pole „Ø délka ryby (cm)“ a pod ním dopočtená Ø hmotnost kusu (kg / ks), sloupec „Ø ryba“ (např. „Ø 32,5 cm · Ø 500 g“) v seznamu, ve Statistikách (tabulka zarybnění, tooltip značky, PDF) a v CSV zarybnění (`avg_length_cm`, `avg_weight_kg`); Přehledy: období, uložit uzávěrku, Tisk / PDF.
- [ ] Statistiky a predikce → Statistika: rozsah (celá historie / sezona) a vždy viditelné „Zobrazené dny“ omezené rozsahem (kalendář nepustí mimo, data mimo se oříznou s poznámkou, „Celý rozsah“ vrátí celé období), info-tipy (i) u ovládání a grafů, rybářský tlak vůči obvyklému slovně (Ani noha pod 0,3× · Slabší do 0,8× · Obvyklý tlak do 1,2× · Silný tlak do 1,6× · Extrémní tlak), číslo × obvyklého pod ním, v grafu pásma a čárkovaná čára 1×; i v Přehledech, tisku, CSV a v účtu rybáře „Jak se posledně dařilo ostatním“), Stáhnout PDF (souhrn, grafy a zarybnění podle nastavení, A4), délka úlovků: okno Den = krabicové grafy (min–max, kvartily, medián, průměr), Měsíc/Celkem = jednotlivé úlovky + průměr, medián a pás min–max, osa podle rozsahu délek; graf a dlaždice Zbývající ryby (nasazené kusy − ulovené, stav ke dni, nezávisí na okně) a tabulka po druzích, okno Celkem / Měsíc / Den (kumulativně / klouzavých 30 dní / den), filtr revíru a druhu; grafy úlovky + hmotnost, průměrná délka, rybářský tlak, úspěšnost; značky zarybnění a tooltip s nasazenými druhy; počasí dne v tooltipu (den/noc °C, obloha, jev, vítr a nárazy, srážky, tlak, východ–západ slunce; data z Open-Meteo, úloha `weather`, přiložený `config/weather/<revír>.json`). Zaškrtávátko „Počasí v grafech“ (pamatuje si se) = malé ikony počasí nad grafy (u dlouhého období proředěné, při dostatku místa i teplota), i v PDF. Sekce „Nejúspěšnější rybáři“ – tři karty po top 3: Nejvíc ryb, Největší ryba (druh, hmotnost, den), Nejefektivnější (Ø úlovků na místenku, jen s aspoň 3 místenkami; jinak hláška); jméno, kód z exportu dat a medaile, filtr revíru a druhu, i v PDF. „Data CSV“ jedním klikem stáhne ZIP se dvěma soubory za zobrazené dny podle nastavení (rozsah, revír, druh, okno): statistiky-dny-….csv = hodnoty grafů po dnech jako čistá čísla (vč. počasí) a zarybneni-….csv = záznamy o skutečném zarybnění; tabulka po dnech na stránce není.
- [ ] Statistiky a predikce → záložka Predikce (pamatuje se, odkaz `#statistics/prediction`): bez modelu výzva k tréninku; tlačítko „Přetrénovat“ s rozsahem od–do (prázdné = celá historie, stačí jedna mez) → hláška s počtem dní; výběr revíru a modelu (Multimodel, laťky, lineární, stromy, nadstavby nad LR – info-tip popíše model); tři karty Zítra / Pozítří / Za 3 dny: šance na úlovek v % s pruhem a rozpětím, rybářský tlak slovně a ≈ rybářů, úlovky na místenku, Ø délka, předprodej, od zarybnění (dny · lovné dny · rybáři, info-tip; v den plánovaného zarybnění „v den zarybnění (plánované)“), počasí (předpověď), plánované zarybnění, zavřený den = „Zavřeno“; čtyři grafy (šance, tlak s pásmy, úlovky, délka): 21 dní skutečnosti plnou čarou, předpověď čárkovaně s pásem obvyklé chyby, dnešek zvýrazněný, tooltipy; tabulka Kvalita modelů (chyba po cílech, dovednost, kliknutím výběr modelu); při méně než 30 dnech upozornění „Málo dat“; stav tréninku a datum dalšího automatického doučení; přepínač Predikce (vypnuto = jen hláška, model zůstane, výběr modelu zmizí) a volba Automatické doučení (Ručně / Týdně / Měsíčně / Jednou za sezonu – při otevření sezony), obojí s hláškou a zápisem do auditu.

## 5. Admin – provoz
- [ ] Zálohy: Zálohovat nyní, stáhnout, Obnovit (OBNOVIT + kód 2FA) → data se vrátí, vznikne pojistná záloha.
- [ ] Automatická obnova: zastavit server, poškodit `data/mistenka.sqlite` (např. přepsat začátek souboru), spustit → server obnoví poslední zálohu, poškozený soubor je v `data/corrupt/`, admini mají e-mail.
- [ ] Audit změn: role, nastavení, zálohy.
- [ ] Ochrana osobních údajů: patička → `privacy.html`; v Nastavení → Organizace doplnit sídlo, IČO, e-mail pro žádosti a lhůty.

## Posun času

Datum a čas serveru lze ve vývojovém režimu posunout (konec dne lovu, lhůty odevzdání, konec sezony → automatická uzávěrka, lhůty uchování):

```bash
curl -X POST localhost:3000/api/dev/clock -H "Content-Type: application/json" -d '{"now":"2026-12-01T08:00:00Z"}'
curl -X POST localhost:3000/api/dev/clock -H "Content-Type: application/json" -d '{"now":null}'   # zpět na skutečný čas
```

Nalezené chyby si zapisujte i s krokem, který k nim vedl, a stránkou (adresou).

// =========================================================================
// LUBAS WMS v5.60 - BACKEND SYSTEM & DASHBOARD SUITE + MODULE FOTO MWG
// Baza danych: BigQuery (lubas-prod-erp-enovoapi-0.Lubas_WMS_2)
// Kontrola Dostępów: Arkusz Google (1XO7B4t49hlOyg3yMews6rV9bkFQRUcCCHsJUIpysT2QU)
// Shared Drive Foto MWG: 1ICEK6b9DkNdzJvoomDIrgNl2efdMXMdI
// =========================================================================

var BQ_PROJECT_ID        = 'lubas-prod-erp-enovoapi-0';
var BQ_DATASET_ID        = 'Lubas_WMS_2';
var BQ_TABLE_ID          = 'wms_dataset'; 
var SPREADSHEET_USERS_ID = '1XO7B4t49hlOyg3yMews6rV9bkFQRUcCCHsJUIpysT2QU';
var SHARED_DRIVE_FOTO_ID = '1ICEK6b9DkNdzJvoomDIrgNl2efdMXMdI';
var LOKALIZACJA_WYPOZYCZONE = 'WYPOŻYCZONE';

// Czy towar ma zaznaczoną "Możliwość wypożyczenia" (kolumna Q w arkuszu Towary kod P).
// Kolumnę szukamy po nazwie zawierającej "wypo", bo BigQuery może ją zapisać
// z podkreślnikami zamiast polskich znaków/spacji.
function czyTowarDoWypozyczenia(kod) {
  var sql = "SELECT * FROM `lubas-prod-erp-enovoapi-0.Lubas_WMS_2.Towary_kod_P` " +
            "WHERE UPPER(TRIM(Kod_WMS)) = '" + kod + "' LIMIT 20";
  var res = BigQuery.Jobs.query({ query: sql, useLegacySql: false }, BQ_PROJECT_ID);
  var pola = (res.schema && res.schema.fields) || [];
  var idx = -1;
  for (var i = 0; i < pola.length; i++) {
    if (String(pola[i].name).toLowerCase().indexOf("wypo") !== -1) { idx = i; break; }
  }
  if (idx === -1) {
    throw new Error("W tabeli BigQuery Towary_kod_P nie widać kolumny „Możliwość wypożyczenia”. Zaktualizuj schemat tabeli.");
  }
  var tak = ["TAK", "T", "1", "TRUE", "PRAWDA", "X", "YES", "Y"];
  for (var r = 0; r < (res.rows || []).length; r++) {
    var v = String(res.rows[r].f[idx].v === null ? "" : res.rows[r].f[idx].v).trim().toUpperCase();
    if (tak.indexOf(v) !== -1) return true;
  }
  return false;
}

// Ile sztuk danego towaru ma aktualnie wypożyczone dana osoba.
function pobierzWypozyczonePrzez(kod, pracownik) {
  var sql = "SELECT COALESCE(SUM(CASE WHEN UPPER(typ) = 'WYPOŻYCZENIE' THEN ilosc ELSE -ilosc END), 0) " +
            "FROM `lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset` " +
            "WHERE UPPER(TRIM(towar)) = '" + kod + "' AND UPPER(typ) IN ('WYPOŻYCZENIE', 'ZWROT') " +
            "AND LOWER(TRIM(pracownik)) = '" + String(pracownik).toLowerCase().replace(/'/g, "") + "'";
  var res = BigQuery.Jobs.query({ query: sql, useLegacySql: false }, BQ_PROJECT_ID);
  var v = (res.rows && res.rows.length > 0) ? parseFloat(res.rows[0].f[0].v) || 0 : 0;
  return Math.round(v * 100) / 100;
}

function pobierzPrefiksMagazynu(magazyn) {
  var nazwa = String(magazyn || '').trim().toLowerCase();
  if (!nazwa) return null;
  if (nazwa.indexOf('wyrobow gotowych') !== -1 || nazwa.indexOf('wyrobów gotowych') !== -1 || nazwa.indexOf('mwg') !== -1) return '01';
  if (nazwa.indexOf('marketing') !== -1) return '02';
  if (nazwa.indexOf('pozostałe') !== -1 || nazwa.indexOf('pozostale') !== -1) return '08';
  return null;
}

function dodajFiltrMagazynuDoZapytania(sql, magazyn, kolumnaLokalizacji) {
  var prefix = pobierzPrefiksMagazynu(magazyn);
  if (!prefix || !kolumnaLokalizacji) return sql;
  var filtr = " REGEXP_EXTRACT(CAST(" + kolumnaLokalizacji + " AS STRING), r'^(\\d{2})') = '" + prefix + "' ";
  if (sql.toUpperCase().indexOf('WHERE') !== -1) {
    return sql.replace(/WHERE/i, 'WHERE ' + filtr + ' AND ');
  }
  return sql + ' WHERE ' + filtr;
}

function doGet(e) {
  try {
    if (e.parameter && e.parameter.akcja === "pobierz_stan") {
      var kodTowaru = (e.parameter.kod_towaru || "").trim();
      var polka = (e.parameter.polka || "").trim().toUpperCase();
      var stan = pobierzAktualnyStan(kodTowaru, polka);
      return ContentService.createTextOutput(JSON.stringify({ status: "SUCCESS", stan: stan })).setMimeType(ContentService.MimeType.JSON);
    }
    return ContentService.createTextOutput(JSON.stringify({ status: "ERROR", message: "Brak parametrów." })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ status: "ERROR", message: err.toString() })).setMimeType(ContentService.MimeType.JSON);
  }
}

function doPost(e) {
  try {
    zapiszLogDoArkusza("INFO", "Odebrano żądanie POST", e.postData.contents);
    var data = {};
    var surowyTekst = e.postData.contents;
    
    if (surowyTekst.indexOf("{") === 0) {
      data = JSON.parse(surowyTekst);
    } else {
      var pary = surowyTekst.split("&");
      for (var i = 0; i < pary.length; i++) {
        var k_v = pary[i].split("=");
        var klucz = decodeURIComponent(k_v[0]);
        var wartosc = k_v.length > 1 ? decodeURIComponent(k_v[1].replace(/\+/g, " ")) : "";
        data[klucz] = wartosc;
      }
    }

    // ==========================================
    // 1. WERYFIKACJA UŻYTKOWNIKA (PROSTO Z BIGQUERY)
    // ==========================================
    if (data.akcja === "weryfikuj_user") {
      var emailSearch = String(data.email || "").trim().toLowerCase();
      var hasloSearch = String(data.haslo || "").trim();
      
      try {
        var sqlUser = `
          SELECT Email, Haslo, Nazwisko_Imie, Rola, Dostepne_Magazyny, Domyslny_Magazyn
          FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_uzytkownicy\`
          WHERE LOWER(TRIM(Email)) = '${emailSearch}'
          LIMIT 1
        `;
        
        var resUser = BigQuery.Jobs.query({ query: sqlUser, useLegacySql: false }, BQ_PROJECT_ID);
        
        if (resUser.rows && resUser.rows.length > 0) {
          var row = resUser.rows[0].f;
          var dbHaslo = String(row[1].v || "").trim();
          
          if (dbHaslo === hasloSearch) {
            var nazwaPracownika = String(row[2].v || "").trim();
            var rolaPracownika = String(row[3].v || "operator").trim().toLowerCase();
            var dostepneMagazyny = String(row[4].v || "Magazyn pozostałe").trim();
            var domyslnyMagazyn = String(row[5].v || "Magazyn pozostałe").trim();

            if (!dostepneMagazyny || dostepneMagazyny.length === 0) {
              dostepneMagazyny = "Magazyn pozostałe";
            }

            return ContentService.createTextOutput(JSON.stringify({
              status: "SUCCESS",
              message: "DOZWOLONY",
              nazwa: nazwaPracownika,
              rola: rolaPracownika,
              magazyny: dostepneMagazyny,
              domyslny_magazyn: domyslnyMagazyn
            })).setMimeType(ContentService.MimeType.JSON);
          } else {
            return ContentService.createTextOutput(JSON.stringify({
              status: "ERROR",
              message: "NIEPRAWIDŁOWE_HASŁO"
            })).setMimeType(ContentService.MimeType.JSON);
          }
        } else {
          return ContentService.createTextOutput(JSON.stringify({
            status: "ERROR",
            message: "NIE_ZNALEZIONO_EMAILA"
          })).setMimeType(ContentService.MimeType.JSON);
        }
      } catch (err) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "ERROR",
          message: "BŁĄD_BIGQUERY_USER: " + err.toString()
        })).setMimeType(ContentService.MimeType.JSON);
      }
    }

    // ==========================================
    // 1B. FOTODOKUMENTACJA WYSYŁKI PALET (MWG)
    // ==========================================
    if (data.akcja === "zapisz_foto_wysylke") {
      return zapiszFotoWysylke(data);
    }

    // ==========================================
    // 2. DANE DLA DASHBOARDÓW
    // ==========================================
    if (data.akcja === "pobierz_dane_dashboardu") {
      var wynikFinalny = {
        status: "SUCCESS",
        stany: [],
        braki: [],
        obszary: [],
        pracownicy: [],
        rotacja: [],
        bledy: []
      };
      var magazyn = String(data.magazyn || '').trim();
      var prefiks = pobierzPrefiksMagazynu(magazyn);

      try {
        try {
          var sqlStan = `SELECT * FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.v_pelny_stan_magazynu\` `;
          if (prefiks) {
            // aktualna_lokalizacja to lista półek po przecinku, np. "08-23-01-C-01, ŚLUSARNIA OGÓLNA"
            sqlStan += ` WHERE REGEXP_CONTAINS(CAST(aktualna_lokalizacja AS STRING), r'(^|,\\s*)` + prefiks + `-') `;
          }
          sqlStan += ` LIMIT 2000`;
          var resStan = BigQuery.Jobs.query({ query: sqlStan, useLegacySql: false }, BQ_PROJECT_ID);
          wynikFinalny.stany = parsujWynikiBQ(resStan);
        } catch(eA) { zapiszLogDoArkusza("ERROR", "Błąd pobierania stanów BQ", eA.toString()); wynikFinalny.bledy.push("Stany (v_pelny_stan_magazynu): " + eA.message); }

        try {
          var sqlBraki = `SELECT * FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.v_aktualne_braki_magazynowe\` `;
          if (prefiks) {
            // Widok braków nie ma kolumny lokalizacji – bierzemy towary, które kiedykolwiek
            // leżały na półkach tego magazynu (również te, których stan spadł już do zera).
            sqlBraki += ` WHERE UPPER(TRIM(towar)) IN (
              SELECT DISTINCT UPPER(TRIM(towar)) FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\`
              WHERE STARTS_WITH(CAST(do_lokalizacji AS STRING), '` + prefiks + `-')
                 OR STARTS_WITH(CAST(z_lokalizacji AS STRING), '` + prefiks + `-')
            ) `;
          }
          sqlBraki += ` LIMIT 1000`;
          var resBraki = BigQuery.Jobs.query({ query: sqlBraki, useLegacySql: false }, BQ_PROJECT_ID);
          wynikFinalny.braki = parsujWynikiBQ(resBraki);
        } catch(eB) { zapiszLogDoArkusza("ERROR", "Błąd pobierania braków BQ", eB.toString()); wynikFinalny.bledy.push("Braki (v_aktualne_braki_magazynowe): " + eB.message); }

        try {
          var sqlObszary = `
            SELECT 
              w.do_lokalizacji AS obszar, 
              SUM(w.ilosc) AS suma_sztuk, 
              COUNT(1) AS ilosc_operacji,
              SUM(w.ilosc * COALESCE(s.cena_jednostkowa, 0)) AS wartosc_pln
            FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\` w
            LEFT JOIN \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.v_pelny_stan_magazynu\` s 
              ON UPPER(TRIM(w.towar)) = UPPER(TRIM(s.towar))
            WHERE (UPPER(TRIM(w.typ)) LIKE '%WYDANIE%' OR UPPER(TRIM(w.typ)) LIKE '%REGAŁ%')
          `;
          if (prefiks) {
            sqlObszary += ` AND (REGEXP_EXTRACT(CAST(w.z_lokalizacji AS STRING), r'^(\\d{2})') = '` + prefiks + `' OR REGEXP_EXTRACT(CAST(w.do_lokalizacji AS STRING), r'^(\\d{2})') = '` + prefiks + `') `;
          }
          sqlObszary += `
            GROUP BY obszar
            ORDER BY wartosc_pln DESC
            LIMIT 15
          `;
          var resObszary = BigQuery.Jobs.query({ query: sqlObszary, useLegacySql: false }, BQ_PROJECT_ID);
          wynikFinalny.obszary = parsujWynikiBQ(resObszary);
        } catch(eC) { zapiszLogDoArkusza("ERROR", "Błąd pobierania obszarów BQ", eC.toString()); }

        try {
          var sqlPracownicy = `
            SELECT 
              TRIM(w.pracownik) AS pracownik, 
              SUM(w.ilosc) AS suma_pobrano, 
              COUNT(1) AS ilosc_wydan,
              SUM(w.ilosc * COALESCE(s.cena_jednostkowa, 0)) AS wartosc_pln
            FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\` w
            LEFT JOIN \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.v_pelny_stan_magazynu\` s 
              ON UPPER(TRIM(w.towar)) = UPPER(TRIM(s.towar))
            WHERE UPPER(TRIM(w.typ)) = 'WYDANIE OSOBA'
              AND w.pracownik IS NOT NULL 
              AND TRIM(w.pracownik) != ''
          `;
          if (prefiks) {
            sqlPracownicy += ` AND (REGEXP_EXTRACT(CAST(w.z_lokalizacji AS STRING), r'^(\\d{2})') = '` + prefiks + `' OR REGEXP_EXTRACT(CAST(w.do_lokalizacji AS STRING), r'^(\\d{2})') = '` + prefiks + `') `;
          }
          sqlPracownicy += `
            GROUP BY pracownik
            ORDER BY wartosc_pln DESC
            LIMIT 15
          `;
          var resPracownicy = BigQuery.Jobs.query({ query: sqlPracownicy, useLegacySql: false }, BQ_PROJECT_ID);
          wynikFinalny.pracownicy = parsujWynikiBQ(resPracownicy);
        } catch(eD) { zapiszLogDoArkusza("ERROR", "Błąd pobierania pracowników BQ", eD.toString()); }

        try {
          var sqlRotacja = `
            SELECT 
              w.towar AS kod,
              COALESCE(s.nazwa_towaru, s.Kod_enova, w.towar) AS nazwa,
              COUNT(1) AS ilosc_pobran,
              SUM(w.ilosc) AS suma_sztuk,
              SUM(w.ilosc * COALESCE(s.cena_jednostkowa, 0)) AS wartosc_pln
            FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\` w
            LEFT JOIN \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.v_pelny_stan_magazynu\` s 
              ON UPPER(TRIM(w.towar)) = UPPER(TRIM(s.towar))
            WHERE (UPPER(TRIM(w.typ)) LIKE '%WYDANIE%' OR UPPER(TRIM(w.typ)) LIKE '%REGAŁ%')
          `;
          if (prefiks) {
            sqlRotacja += ` AND (REGEXP_EXTRACT(CAST(w.z_lokalizacji AS STRING), r'^(\\d{2})') = '` + prefiks + `' OR REGEXP_EXTRACT(CAST(w.do_lokalizacji AS STRING), r'^(\\d{2})') = '` + prefiks + `') `;
          }
          sqlRotacja += `
            GROUP BY kod, nazwa
            ORDER BY suma_sztuk DESC
            LIMIT 15
          `;
          var resRotacja = BigQuery.Jobs.query({ query: sqlRotacja, useLegacySql: false }, BQ_PROJECT_ID);
          wynikFinalny.rotacja = parsujWynikiBQ(resRotacja);
        } catch(eE) { zapiszLogDoArkusza("ERROR", "Błąd pobierania rotacji BQ", eE.toString()); }

        return ContentService.createTextOutput(JSON.stringify(wynikFinalny)).setMimeType(ContentService.MimeType.JSON);

      } catch (errBQ) {
        return ContentService.createTextOutput(JSON.stringify({ status: "ERROR", message: "Błąd łączny BigQuery: " + errBQ.toString() })).setMimeType(ContentService.MimeType.JSON);
      }
    }

    // ==========================================
    // 3. SPRAWDZANIE STANU TOWARU WE WSZYSTKICH LOKALIZACJACH
    // ==========================================
    if (data.akcja === "sprawdz_lokalizacje_towaru") {
      var kodTowaruSearch = (data.kod_towaru || "").trim().toUpperCase();
      
      var sqlNazwa = `
        SELECT Nazwa_WMS 
        FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.Towary_kod_P\`
        WHERE UPPER(TRIM(Kod_WMS)) = '${kodTowaruSearch}'
          AND Nazwa_WMS IS NOT NULL 
          AND TRIM(Nazwa_WMS) != ''
        ORDER BY LENGTH(Nazwa_WMS) DESC
        LIMIT 1
      `;
      var resNazwa = BigQuery.Jobs.query({ query: sqlNazwa, useLegacySql: false }, BQ_PROJECT_ID);
      var nazwa = (resNazwa.rows && resNazwa.rows.length > 0 && resNazwa.rows[0].f[0].v !== null) ? String(resNazwa.rows[0].f[0].v).trim() : "Brak opisu w bazie";

      var sqlPolki = `
        WITH Ruchy AS (
          SELECT do_lokalizacji AS polka, ilosc AS zmiana FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\` WHERE UPPER(TRIM(towar)) = '${kodTowaruSearch}'
          UNION ALL
          SELECT z_lokalizacji AS polka, -ilosc AS zmiana FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\` WHERE UPPER(TRIM(towar)) = '${kodTowaruSearch}'
        )
        SELECT polka, SUM(zmiana) AS stan
        FROM Ruchy
        WHERE UPPER(polka) NOT IN ('DOSTAWCA', 'PRODUKCJA', 'WYPOŻYCZONE')
        GROUP BY polka
        HAVING stan > 0
        ORDER BY stan DESC
      `;
      var resPolki = BigQuery.Jobs.query({ query: sqlPolki, useLegacySql: false }, BQ_PROJECT_ID);
      
      var lokalizacje = [];
      var sumaOgolna = 0;
      
      if (resPolki.rows && resPolki.rows.length > 0) {
        for (var i = 0; i < resPolki.rows.length; i++) {
          var p = String(resPolki.rows[i].f[0].v);
          var s = Math.round((parseFloat(resPolki.rows[i].f[1].v) || 0) * 100) / 100;
          lokalizacje.push({ polka: p, ilosc: s });
          sumaOgolna += s;
        }
      }

      // Kto ma ten towar wypożyczony
      var wypozyczenia = [];
      try {
        var sqlWyp = `
          SELECT TRIM(pracownik) AS osoba,
                 SUM(CASE WHEN UPPER(typ) = 'WYPOŻYCZENIE' THEN ilosc ELSE -ilosc END) AS ilosc
          FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\`
          WHERE UPPER(TRIM(towar)) = '${kodTowaruSearch}' AND UPPER(typ) IN ('WYPOŻYCZENIE', 'ZWROT')
          GROUP BY osoba
          HAVING ilosc > 0
          ORDER BY osoba
        `;
        var resWyp = BigQuery.Jobs.query({ query: sqlWyp, useLegacySql: false }, BQ_PROJECT_ID);
        (resWyp.rows || []).forEach(function (row) {
          wypozyczenia.push({ osoba: String(row.f[0].v), ilosc: Math.round((parseFloat(row.f[1].v) || 0) * 100) / 100 });
        });
      } catch (eWyp) { zapiszLogDoArkusza("ERROR", "Błąd pobierania wypożyczeń", eWyp.toString()); }

      return ContentService.createTextOutput(JSON.stringify({
        status: "SUCCESS",
        kod: kodTowaruSearch,
        nazwa: nazwa,
        suma: Math.round(sumaOgolna * 100) / 100,
        lokalizacje: lokalizacje,
        wypozyczenia: wypozyczenia
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ==========================================
    // 3B. LISTA WSZYSTKICH AKTUALNYCH WYPOŻYCZEŃ
    // ==========================================
    if (data.akcja === "lista_wypozyczen") {
      var sqlLista = `
        WITH saldo AS (
          SELECT
            TRIM(pracownik) AS osoba,
            UPPER(TRIM(towar)) AS towar,
            SUM(CASE WHEN UPPER(typ) = 'WYPOŻYCZENIE' THEN ilosc ELSE -ilosc END) AS ilosc,
            MAX(IF(UPPER(typ) = 'WYPOŻYCZENIE', CAST(data_czas AS STRING), NULL)) AS od_kiedy
          FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\`
          WHERE UPPER(typ) IN ('WYPOŻYCZENIE', 'ZWROT')
          GROUP BY osoba, towar
        ),
        nazwy AS (
          SELECT UPPER(TRIM(Kod_WMS)) AS towar, ANY_VALUE(Nazwa_WMS) AS nazwa, ANY_VALUE(Jednostka_miary) AS jm
          FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.Towary_kod_P\`
          GROUP BY towar
        )
        SELECT s.osoba, s.towar, COALESCE(n.nazwa, ''), s.ilosc, COALESCE(n.jm, 'szt.'), s.od_kiedy
        FROM saldo s
        LEFT JOIN nazwy n USING (towar)
        WHERE s.ilosc > 0
        ORDER BY s.osoba, s.towar
      `;
      var resLista = BigQuery.Jobs.query({ query: sqlLista, useLegacySql: false }, BQ_PROJECT_ID);
      var lista = (resLista.rows || []).map(function (row) {
        return {
          osoba: String(row.f[0].v || ""),
          towar: String(row.f[1].v || ""),
          nazwa: String(row.f[2].v || ""),
          ilosc: Math.round((parseFloat(row.f[3].v) || 0) * 100) / 100,
          jm: String(row.f[4].v || "szt."),
          od_kiedy: String(row.f[5].v || "").substring(0, 16).replace("T", " ")
        };
      });
      // Liczba wypożyczeń i zwrotów z ostatnich 30 dni (do raportu)
      var statystyki = { wypozyczen_30: 0, zwrotow_30: 0 };
      try {
        var sqlStat = `
          SELECT
            COUNTIF(UPPER(typ) = 'WYPOŻYCZENIE') AS wyp,
            COUNTIF(UPPER(typ) = 'ZWROT') AS zwr
          FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\`
          WHERE UPPER(typ) IN ('WYPOŻYCZENIE', 'ZWROT')
            AND SAFE_CAST(SUBSTR(CAST(data_czas AS STRING), 1, 10) AS DATE) >= DATE_SUB(CURRENT_DATE('Europe/Warsaw'), INTERVAL 30 DAY)
        `;
        var resStat = BigQuery.Jobs.query({ query: sqlStat, useLegacySql: false }, BQ_PROJECT_ID);
        if (resStat.rows && resStat.rows.length > 0) {
          statystyki.wypozyczen_30 = parseInt(resStat.rows[0].f[0].v, 10) || 0;
          statystyki.zwrotow_30 = parseInt(resStat.rows[0].f[1].v, 10) || 0;
        }
      } catch (eStat) { zapiszLogDoArkusza("ERROR", "Błąd statystyk wypożyczeń", eStat.toString()); }

      return ContentService.createTextOutput(JSON.stringify({ status: "SUCCESS", wypozyczenia: lista, statystyki: statystyki }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // ==========================================
    // 4. POBIERANIE NAZWY I JEDNOSTKI MIARY
    // ==========================================
    if (data.akcja === "pobierz_nazwe_towaru") {
      var kodTowaruSearch = (data.kod_towaru || "").trim().toUpperCase();
      var cache = CacheService.getScriptCache();
      var cacheKey = "JM_" + kodTowaruSearch;
      var cachedData = cache.get(cacheKey);

      if (cachedData !== null) {
        var parsed = JSON.parse(cachedData);
        return ContentService.createTextOutput(JSON.stringify({ 
          status: "SUCCESS", 
          nazwa: parsed.nazwa, 
          jednostka: parsed.jednostka 
        })).setMimeType(ContentService.MimeType.JSON);
      }

      var sqlQuery = `
        SELECT 
          Nazwa_WMS, 
          COALESCE(TRIM(Jednostka_miary), 'szt.') AS jm 
        FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.Towary_kod_P\`
        WHERE UPPER(TRIM(Kod_WMS)) = '${kodTowaruSearch}'
          AND Nazwa_WMS IS NOT NULL 
          AND TRIM(Nazwa_WMS) != ''
        ORDER BY LENGTH(Nazwa_WMS) DESC
        LIMIT 1
      `;
      var res = BigQuery.Jobs.query({ query: sqlQuery, useLegacySql: false }, BQ_PROJECT_ID);
      var rows = res.rows;
      var nazwa = "";
      var jednostka = "szt.";

      if (rows && rows.length > 0) {
        if (rows[0].f[0].v !== null) nazwa = String(rows[0].f[0].v).trim();
        if (rows[0].f[1] && rows[0].f[1].v !== null && String(rows[0].f[1].v).trim() !== "") {
          jednostka = String(rows[0].f[1].v).trim();
        }
      }

      var payload = { nazwa: nazwa, jednostka: jednostka };
      cache.put(cacheKey, JSON.stringify(payload), 21600);

      return ContentService.createTextOutput(JSON.stringify({ 
        status: "SUCCESS", 
        nazwa: nazwa, 
        jednostka: jednostka 
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // ==========================================
    // 5. OBSŁUGA KOLEJKI DRUKU
    // ==========================================
    if (data.akcja === "dodaj_do_kolejki") {
      var idZadania = dodajDoKolejkiDruku(data.zpl);
      return ContentService.createTextOutput(JSON.stringify({ status: "SUCCESS", id: idZadania })).setMimeType(ContentService.MimeType.JSON);
    }

    if (data.akcja === "pobierz_kolejke") {
      var zplKod = pobierzINastepnyWydruk();
      return ContentService.createTextOutput(JSON.stringify({ zpl: zplKod })).setMimeType(ContentService.MimeType.JSON);
    }
    
    // ==========================================
    // 6. OPERACJA ZAPISU RUCHU WMS
    // ==========================================
    var towarRaw = (data.towar || "").trim().toUpperCase();
    if (!/^[A-Z]\d{5}$/.test(towarRaw)) {
      throw new Error("Nieprawidłowy kod towaru: '" + towarRaw + "'. Wymagana litera + 5 cyfr.");
    }
    var towar = towarRaw;

    var typOperacji = (data.typ || "PRZYJĘCIE").toUpperCase();
    var zLokalizacji = (data.Z_Lokalizacji || "").trim();
    var doLokalizacji = (data.Do_Lokalizacji || "").trim();
    var lokalizacjaRegex = /^\d{2}-\d{2}-\d{2}-[A-Za-z]-\d{2}$/;

    // Wypożyczalnia: towar "wędruje" między półką a pseudo-lokalizacją WYPOŻYCZONE,
    // a osoba, która go ma, jest w kolumnie pracownik.
    if (typOperacji === "WYPOŻYCZENIE") {
      doLokalizacji = LOKALIZACJA_WYPOZYCZONE;
    } else if (typOperacji === "ZWROT") {
      zLokalizacji = LOKALIZACJA_WYPOZYCZONE;
      if (!lokalizacjaRegex.test(doLokalizacji)) {
        throw new Error("Półka, na którą wraca towar, musi mieć format: 00-00-00-A-00.");
      }
    }
    if (typOperacji === "WYPOŻYCZENIE" || typOperacji === "ZWROT") {
      if (!czyTowarDoWypozyczenia(towar)) {
        throw new Error("Towar " + towar + " nie jest oznaczony jako możliwy do wypożyczenia (kolumna „Możliwość wypożyczenia” w Towary kod P).");
      }
    }

    if (typOperacji !== "PRZYJĘCIE" && typOperacji !== "ZWROT" && !lokalizacjaRegex.test(zLokalizacji)) {
      throw new Error("Półka źródłowa musi mieć format: 00-00-00-A-00.");
    }

    if (typOperacji === "PRZYJĘCIE" || typOperacji === "PRZESUNIĘCIE") {
      if (!lokalizacjaRegex.test(doLokalizacji)) {
        throw new Error("Lokalizacja docelowa musi mieć format: 00-00-00-A-00.");
      }
    } else if (typOperacji === "WYDANIE REGAŁ" || typOperacji === "WYDANIE (REGAŁ)") {
      if (!doLokalizacji || doLokalizacji.length < 2) {
        throw new Error("Wymagane podanie nazwy regału/strefy docelowej.");
      }
    }

    var pracownikSurowy = (data.pracownik || data.operator || "").trim();
    if (pracownikSurowy.indexOf("@") !== -1) {
      pracownikSurowy = pracownikSurowy.split("@")[0].replace(/\./g, " ");
    }
    pracownikSurowy = pracownikSurowy.replace(/[^a-zA-Zà-žÀ-Ž\s-]/g, "").replace(/\s+/g, " ").trim();
    var czesciImienia = pracownikSurowy.split(" ");
    if (czesciImienia.length < 2 || czesciImienia[0].length < 2 || czesciImienia[1].length < 2) {
      throw new Error("Nieprawidłowe dane pracownika: Wymagane pełne imię i nazwisko.");
    }
    var pracownik = czesciImienia.map(function(slowo) {
      return slowo.charAt(0).toUpperCase() + slowo.slice(1).toLowerCase();
    }).join(" ");

    var teraz = new Date(new Date().getTime() + (2 * 60 * 60 * 1000));
    var isoZlokalizowany = teraz.toISOString().replace('T', ' ').substring(0, 19);

    var idRuchu = "RUCH-" + Utilities.formatDate(teraz, "GMT", "yyyyMMdd-HHmmss");
    // Ilość może być dziesiętna (kg, l, m...) – przecinek lub kropka, zaokrąglenie do 2 miejsc
    var iloscTekst = String(data.ilosc || "").replace(/\s/g, "").replace(",", ".");
    if (!/^\d+(\.\d+)?$/.test(iloscTekst)) {
      throw new Error("Nieprawidłowa ilość: '" + data.ilosc + "'. Podaj liczbę, maks. 2 miejsca po przecinku.");
    }
    var ilosc = Math.round(parseFloat(iloscTekst) * 100) / 100;
    if (!(ilosc > 0)) {
      throw new Error("Ilość musi być większa od 0.");
    }
    var operator = data.operator || "";

    // Ochrona przed duplikatami: aplikacja wysyła id_operacji, takie samo przy ponowieniu
    // tej samej operacji. Jeśli ruch z tym id już jest w bazie – nie zapisujemy drugi raz.
    var idOperacji = String(data.id_operacji || "").trim();
    if (!/^[A-Za-z0-9]{6,40}$/.test(idOperacji)) idOperacji = "";
    if (idOperacji) {
      var istniejacy = znajdzRuchPoIdOperacji(idOperacji);
      if (istniejacy) {
        return ContentService.createTextOutput(JSON.stringify({
          status: "SUCCESS", id_ruchu: istniejacy, juz_zapisane: true
        })).setMimeType(ContentService.MimeType.JSON);
      }
      idRuchu += "-" + idOperacji;
    }

    var wiersz = {
      insertId: idOperacji || idRuchu,
      json: {
        id_ruchu: String(idRuchu),
        data_czas: isoZlokalizowany,
        operator: String(operator),
        typ: String(typOperacji).toUpperCase(),
        towar: String(towar),
        ilosc: ilosc,
        z_lokalizacji: String(zLokalizacji).toUpperCase(),
        do_lokalizacji: String(doLokalizacji).toUpperCase(),
        pracownik: String(pracownik)
      }
    };

    var przychodNaPolke = (wiersz.json.typ === "PRZYJĘCIE" || wiersz.json.typ === "ZWROT");
    var polkaDoArkusza = przychodNaPolke ? wiersz.json.do_lokalizacji : wiersz.json.z_lokalizacji;
    if (wiersz.json.typ === "ZWROT") {
      var wypozyczone = pobierzWypozyczonePrzez(wiersz.json.towar, wiersz.json.pracownik);
      if (wypozyczone < ilosc) {
        throw new Error(wiersz.json.pracownik + " ma wypożyczone tylko " + wypozyczone + " szt. towaru " + wiersz.json.towar + ".");
      }
    } else if (wiersz.json.typ !== "PRZYJĘCIE") {
      var aktualnyStan = pobierzAktualnyStan(wiersz.json.towar, polkaDoArkusza);
      if (aktualnyStan < ilosc) {
        throw new Error("Brak wystarczającej ilości towaru na półce " + polkaDoArkusza + ". Dostępne: " + aktualnyStan);
      }
    }

    var dataLoad = { rows: [wiersz] };
    var odpowiedzBQ = BigQuery.Tabledata.insertAll(dataLoad, BQ_PROJECT_ID, BQ_DATASET_ID, BQ_TABLE_ID);
    
    if (odpowiedzBQ.insertErrors && odpowiedzBQ.insertErrors.length > 0) {
      throw new Error("BigQuery insert error: " + JSON.stringify(odpowiedzBQ.insertErrors));
    }

    aktualizujArkuszStanow(wiersz.json.towar, polkaDoArkusza, wiersz.json.typ, wiersz.json.ilosc);
    
    return ContentService.createTextOutput(JSON.stringify({ status: "SUCCESS", id_ruchu: idRuchu })).setMimeType(ContentService.MimeType.JSON);
                         
  } catch (error) {
    zapiszLogDoArkusza("ERROR", "Wyjątek w doPost", error.toString());
    return ContentService.createTextOutput(JSON.stringify({ status: "ERROR", message: error.toString() })).setMimeType(ContentService.MimeType.JSON);
  }
}

// =========================================================================
// STRUKTURA FOLDERÓW: ROK / MIESIĄC / NUMER_WYSYŁKI + DATA W NAZWIE PLIKU
// =========================================================================
function zapiszFotoWysylke(data) {
  var logDetails = [];
  try {
    logDetails.push("Rozpoczęto zapis foto-wysyłki dla magazynu: " + (data.magazyn || "MWG"));
    
    var nrZamowienia = String(data.numer_zamowienia || "").trim().toUpperCase();
    if (!/^WYSYLKA\/\d{4}\/(0[1-9]|1[0-2])\/\d{6}$/.test(nrZamowienia)) {
      throw new Error("Nieprawidłowy numer wysyłki. Wymagany format: WYSYLKA/RRRR/MM/NNNNNN.");
    }
    
    logDetails.push("Numer wysyłki: " + nrZamowienia);

    var plikiFoto = [];
    if (typeof data.zdjecia === "string") {
      try {
        plikiFoto = JSON.parse(data.zdjecia);
        logDetails.push("Sparsowano JSON zdjęć. Łącznie sztuk: " + plikiFoto.length);
      } catch (eJson) {
        logDetails.push("Błąd JSON parse zdjęć: " + eJson.toString());
        throw new Error("Nieprawidłowy ciąg JSON zdjęć.");
      }
    } else if (Array.isArray(data.zdjecia)) {
      plikiFoto = data.zdjecia;
      logDetails.push("Odebrano tablicę zdjęć. Łącznie sztuk: " + plikiFoto.length);
    }

    if (!plikiFoto || plikiFoto.length === 0) throw new Error("Tablica zdjęć jest pusta.");

    // Parsowanie ROK/MIESIĄC z formatu WYSYLKA/RRRR/MM/NNNNNN
    var czesciZam = nrZamowienia.split("/");
    var rokFolder = czesciZam[1];
    var miesiacFolder = czesciZam[2];

    var zamCzyste = nrZamowienia.replace(/[\/\\?%*:|"<>]/g, "-");
    logDetails.push("Struktura docelowa: " + rokFolder + " / " + miesiacFolder + " / " + zamCzyste);

    // Tworzenie hierarchii folderów: Główny -> Rok -> Miesiąc -> Podfolder wysyłki
    var mainFolder = DriveApp.getFolderById(SHARED_DRIVE_FOTO_ID);
    var folderRok = pobierzLUBStworzFolder(mainFolder, rokFolder);
    var folderMiesiac = pobierzLUBStworzFolder(folderRok, miesiacFolder);
    var folderZamowienia = pobierzLUBStworzFolder(folderMiesiac, zamCzyste);

    var terazTime = Utilities.formatDate(new Date(), "GMT+2", "yyyyMMdd_HHmmss");
    var linkiZdjec = [];

    for (var i = 0; i < plikiFoto.length; i++) {
      var rawBase64 = String(plikiFoto[i] || "").trim();
      if (!rawBase64) continue;

      if (rawBase64.indexOf(",") !== -1) {
        rawBase64 = rawBase64.split(",")[1];
      }

      rawBase64 = rawBase64.replace(/ /g, "+");

      try {
        var decodedBytes = Utilities.base64Decode(rawBase64);
        var nazwaPliku = zamCzyste + "_" + terazTime + "_FOTO_" + (i + 1) + ".jpg";
        var blob = Utilities.newBlob(decodedBytes, "image/jpeg", nazwaPliku);
        var file = folderZamowienia.createFile(blob);
        linkiZdjec.push(file.getUrl());
        logDetails.push("Plik " + (i + 1) + " zapisany na Drive: " + nazwaPliku);
      } catch (errDecode) {
        var dtl = "Błąd dekodowania pliku #" + (i + 1) + ": " + errDecode.toString() + " | Długość: " + rawBase64.length;
        logDetails.push(dtl);
        zapiszLogDoArkusza("ERROR", "ZapisFoto_DecodeError", dtl);
        throw new Error(dtl);
      }
    }

    var terazBQ = new Date(new Date().getTime() + (2 * 60 * 60 * 1000)).toISOString().replace('T', ' ').substring(0, 19);
    var idWysylki = "WYS-" + Utilities.formatDate(new Date(), "GMT", "yyyyMMdd-HHmmss");
    var operator = String(data.operator || "");
    var pracownik = String(data.pracownik || operator);
    var magazyn = String(data.magazyn || "Magazyn Wyrobów Gotowych");

    var sqlInsert = `
      INSERT INTO \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_wysylki_fotodokumentacja\`
      (id_wysylki, data_czas, numer_zamowienia, pracownik, operator, magazyn, ilosc_zdjec, folder_drive_url, linki_do_zdjec)
      VALUES (
        '${idWysylki}',
        DATETIME '${terazBQ}',
        '${nrZamowienia}',
        '${pracownik}',
        '${operator}',
        '${magazyn}',
        ${linkiZdjec.length},
        '${folderZamowienia.getUrl()}',
        '${linkiZdjec.join("; ")}'
      )
    `;

    BigQuery.Jobs.query({ query: sqlInsert, useLegacySql: false }, BQ_PROJECT_ID);
    logDetails.push("Wpis dodany do BQ: " + idWysylki);
    zapiszLogDoArkusza("INFO", "ZapisFoto_Success", logDetails.join(" | "));

    return ContentService.createTextOutput(JSON.stringify({
      status: "SUCCESS",
      id_wysylki: idWysylki,
      folder_url: folderZamowienia.getUrl(),
      ilosc: linkiZdjec.length,
      logi: logDetails
    })).setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    logDetails.push("BŁĄD KRYTYCZNY: " + err.toString());
    zapiszLogDoArkusza("ERROR", "ZapisFoto_Exception", logDetails.join(" | "));
    return ContentService.createTextOutput(JSON.stringify({
      status: "ERROR",
      message: err.toString(),
      szczegoly: logDetails
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

function pobierzLUBStworzFolder(parentFolder, nazwaFolderu) {
  var folders = parentFolder.getFoldersByName(nazwaFolderu);
  if (folders.hasNext()) {
    return folders.next();
  } else {
    return parentFolder.createFolder(nazwaFolderu);
  }
}

function parsujWynikiBQ(queryResult) {
  var wynik = [];
  if (queryResult && queryResult.rows) {
    var fields = queryResult.schema.fields;
    for (var i = 0; i < queryResult.rows.length; i++) {
      var obj = {};
      for (var j = 0; j < queryResult.rows[i].f.length; j++) {
        obj[fields[j].name] = queryResult.rows[i].f[j].v !== null ? queryResult.rows[i].f[j].v : "";
      }
      wynik.push(obj);
    }
  }
  return wynik;
}

// Zwraca arkusz roboczy WMS. Po migracji (funkcja przeniesDoNowegoArkusza)
// ID nowego arkusza jest w Właściwościach skryptu pod kluczem WMS_SPREADSHEET_ID.
function pobierzArkuszWMS() {
  var id = PropertiesService.getScriptProperties().getProperty("WMS_SPREADSHEET_ID");
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function dodajDoKolejkiDruku(zplKod) {
  var ss = pobierzArkuszWMS();
  var sheet = ss.getSheetByName("KOLEJKA_DRUKU") || ss.insertSheet("KOLEJKA_DRUKU");
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(["ID_ZADANIA", "DATA_CZAS", "ZPL", "STATUS"]);
  }
  var id = "PRN-" + Utilities.formatDate(new Date(), "GMT+2", "yyyyMMdd-HHmmss-SSS");
  var dataCzas = Utilities.formatDate(new Date(), "GMT+2", "yyyy-MM-dd HH:mm:ss");
  sheet.appendRow([id, dataCzas, zplKod, "OCZEKUJE"]);
  return id;
}

function pobierzINastepnyWydruk() {
  var ss = pobierzArkuszWMS();
  var sheet = ss.getSheetByName("KOLEJKA_DRUKU");
  if (!sheet) return "";
  var data = sheet.getDataRange().getValues();
  for (var i = 1; i < data.length; i++) {
    if (data[i][3] === "OCZEKUJE") {
      var zplKod = data[i][2];
      sheet.deleteRow(i + 1);
      return zplKod;
    }
  }
  return "";
}

// Zwraca id_ruchu już zapisanego ruchu o danym id_operacji (lub null).
// Zapytanie widzi także świeże wiersze z bufora strumieniowego BigQuery.
function znajdzRuchPoIdOperacji(idOperacji) {
  var sql = "SELECT id_ruchu FROM `" + BQ_PROJECT_ID + "." + BQ_DATASET_ID + "." + BQ_TABLE_ID + "` " +
            "WHERE ENDS_WITH(id_ruchu, '-" + idOperacji + "') LIMIT 1";
  var res = BigQuery.Jobs.query({ query: sql, useLegacySql: false }, BQ_PROJECT_ID);
  return (res.rows && res.rows.length > 0) ? String(res.rows[0].f[0].v) : null;
}

function pobierzAktualnyStan(kod, polka) {
  try {
    var sqlQuery = `
      WITH RuchyNaPolce AS (
        SELECT ilosc AS zmiana FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\`
        WHERE UPPER(TRIM(towar)) = '${kod}' AND UPPER(TRIM(do_lokalizacji)) = '${polka}'
        UNION ALL
        SELECT -ilosc AS zmiana FROM \`lubas-prod-erp-enovoapi-0.Lubas_WMS_2.wms_dataset\`
        WHERE UPPER(TRIM(towar)) = '${kod}' AND UPPER(TRIM(z_lokalizacji)) = '${polka}'
      )
      SELECT COALESCE(SUM(zmiana), 0) AS stan FROM RuchyNaPolce
    `;
    var res = BigQuery.Jobs.query({ query: sqlQuery, useLegacySql: false }, BQ_PROJECT_ID);
    if (res.rows && res.rows.length > 0 && res.rows[0].f[0].v !== null) {
      return Math.round((parseFloat(res.rows[0].f[0].v) || 0) * 100) / 100;
    }
    return 0;
  } catch (err) {
    return 0;
  }
}

// Logi trafiają do dziennika Apps Script (Wykonania / Cloud Logging), NIE do arkusza –
// zapis do karty "LOGI SCRIPTU" przepełnił limit 10 mln komórek arkusza.
function zapiszLogDoArkusza(status, akcja, szczegoly) {
  try {
    var tekst = String(szczegoly || "");
    if (tekst.length > 2000) tekst = tekst.substring(0, 2000) + "... [ucięto " + tekst.length + " znaków]";
    var wpis = "[" + status + "] " + akcja + " | " + tekst;
    if (status === "ERROR") console.error(wpis); else console.log(wpis);
  } catch (e) {}
}

function aktualizujArkuszStanow(kod, polka, typ, ilosc) {
  try {
    var ss = pobierzArkuszWMS();
    var sheet = ss.getSheetByName("STAN AKTUALNY") || ss.insertSheet("STAN AKTUALNY");
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(["KOD TOWARU", "PÓŁKA / LOKALIZACJA", "STAN AKTUALNY"]);
    }
    var dane = sheet.getDataRange().getValues();
    var przychod = (typ === "PRZYJĘCIE" || typ === "ZWROT");
    var zmiana = przychod ? parseFloat(ilosc) : -parseFloat(ilosc);
    var znaleziono = false;
    for (var i = 1; i < dane.length; i++) {
      if (dane[i][0] == kod && dane[i][1] == polka) {
        var staryStan = parseFloat(dane[i][2]) || 0;
        var nowyStan = Math.round((staryStan + zmiana) * 100) / 100;
        if (nowyStan < 0) nowyStan = 0;
        sheet.getRange(i + 1, 3).setValue(nowyStan);
        znaleziono = true;
        break;
      }
    }
    if (!znaleziono && przychod) {
      sheet.appendRow([kod, polka, ilosc]);
    }
  } catch (err) {}
}

// =====================================================================
// RATUNEK: stary arkusz jest zablokowany ("document cannot be modified"),
// więc kopiujemy wszystkie karty OPRÓCZ "LOGI SCRIPTU" do NOWEGO arkusza
// i przełączamy na niego skrypt (Właściwość skryptu WMS_SPREADSHEET_ID).
// Stary arkusz zostaje nietknięty (tylko odczyt).
// Uruchom RĘCZNIE z edytora Apps Script, wynik w "Dzienniku wykonania".
// =====================================================================
// Można uruchamiać wielokrotnie: jeśli nowy arkusz już powstał (także w poprzednim,
// przerwanym przebiegu), zostanie użyty ponownie i uzupełniony – nie powstanie drugi.
function przeniesDoNowegoArkusza() {
  var POMIN = ["LOGI SCRIPTU"];
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty("WMS_SPREADSHEET_ID")) {
    throw new Error("Migracja już wykonana: " + props.getProperty("WMS_SPREADSHEET_ID") +
                    ". Usuń właściwość WMS_SPREADSHEET_ID, jeśli chcesz ją powtórzyć.");
  }

  var stary = SpreadsheetApp.getActiveSpreadsheet();
  var nazwaNowego = stary.getName() + " (nowy)";

  // 0. Znajdź nowy arkusz z poprzedniego przebiegu albo utwórz go
  var nowy = null;
  var idWToku = props.getProperty("WMS_MIGRACJA_NOWY_ID");
  if (idWToku) {
    nowy = SpreadsheetApp.openById(idWToku);
  } else {
    var pliki = DriveApp.getFilesByName(nazwaNowego), najnowszy = null;
    while (pliki.hasNext()) {
      var f = pliki.next();
      if (f.isTrashed()) continue;
      if (!najnowszy || f.getDateCreated() > najnowszy.getDateCreated()) najnowszy = f;
    }
    if (najnowszy) nowy = SpreadsheetApp.openById(najnowszy.getId());
  }
  if (nowy) {
    console.log("Kontynuuję na istniejącym arkuszu: " + nowy.getUrl());
  } else {
    nowy = SpreadsheetApp.create(nazwaNowego);
    nowy.getSheets()[0].setName("__TMP__");
    console.log("Utworzono nowy arkusz: " + nowy.getUrl());
  }
  props.setProperty("WMS_MIGRACJA_NOWY_ID", nowy.getId());

  // 1. Skopiuj karty, których jeszcze nie ma w nowym arkuszu
  var pary = [];
  stary.getSheets().forEach(function (src) {
    var nazwa = src.getName();
    if (POMIN.indexOf(nazwa) !== -1) { console.log("POMINIĘTO: " + nazwa); return; }
    var dst = nowy.getSheetByName(nazwa);
    if (dst) { pary.push([src, dst]); return; }
    try {
      dst = src.copyTo(nowy);
      dst.setName(nazwa);
      pary.push([src, dst]);
      console.log("Skopiowano: " + nazwa + " (" + src.getLastRow() + " wierszy)");
    } catch (e) {
      console.error("BŁĄD kopiowania '" + nazwa + "': " + e);
    }
  });
  var tmp = nowy.getSheetByName("__TMP__");
  if (tmp && nowy.getSheets().length > 1) nowy.deleteSheet(tmp);

  // 2. Odtwórz formuły – tylko komórki z formułami, porcjami, błąd jednej karty nie przerywa całości
  var bledy = [];
  pary.forEach(function (para) {
    try {
      odtworzFormuly(para[0], para[1]);
    } catch (e) {
      bledy.push(para[0].getName());
      console.error("BŁĄD formuł w '" + para[0].getName() + "': " + e);
    }
  });

  // 3. Przenieś nowy plik do folderu starego (jeśli się da)
  try {
    var folder = DriveApp.getFileById(stary.getId()).getParents().next();
    DriveApp.getFileById(nowy.getId()).moveTo(folder);
  } catch (e) {
    console.warn("Nowy plik został w 'Mój dysk' (nie udało się przenieść): " + e);
  }

  // 4. Przełącz skrypt na nowy arkusz
  props.setProperty("WMS_SPREADSHEET_ID", nowy.getId());
  props.deleteProperty("WMS_MIGRACJA_NOWY_ID");
  SpreadsheetApp.flush();
  if (bledy.length) console.warn("Sprawdź ręcznie formuły w kartach: " + bledy.join(", "));
  console.log("GOTOWE. Skrypt używa teraz: " + nowy.getUrl());
}

// =====================================================================
// Przepina tabele zewnętrzne BigQuery (czytające z Arkusza Google) ze starego
// arkusza na nowy. Szuka we WSZYSTKICH zbiorach danych projektu BQ_PROJECT_ID.
// 1) Uruchom z TRYB_TESTOWY = true  -> tylko wypisze, co zmieni.
// 2) Sprawdź dziennik, ustaw TRYB_TESTOWY = false i uruchom ponownie.
// =====================================================================
function przepnijTabeleBigQuery() {
  var TRYB_TESTOWY = true;

  var stary = SpreadsheetApp.getActiveSpreadsheet();
  var nowyId = PropertiesService.getScriptProperties().getProperty("WMS_SPREADSHEET_ID");
  if (!nowyId) throw new Error("Brak WMS_SPREADSHEET_ID – najpierw uruchom przeniesDoNowegoArkusza.");
  var nowy = SpreadsheetApp.openById(nowyId);
  var staryId = stary.getId();

  // Mapa gid starej karty -> gid nowej karty (po nazwie), bo ID kart w nowym pliku są inne
  var mapaGid = {};
  stary.getSheets().forEach(function (sh) {
    var n = nowy.getSheetByName(sh.getName());
    if (n) mapaGid[String(sh.getSheetId())] = String(n.getSheetId());
  });

  var zbiory = (BigQuery.Datasets.list(BQ_PROJECT_ID, { all: true }).datasets || []);
  var znaleziono = 0;
  zbiory.forEach(function (ds) {
    var dsId = ds.datasetReference.datasetId;
    if (dsId.charAt(0) === "_") return; // ukryte, tymczasowe zbiory BigQuery
    var res;
    try {
      res = BigQuery.Jobs.query({
        query: "SELECT table_name, ddl FROM `" + BQ_PROJECT_ID + "." + dsId + ".INFORMATION_SCHEMA.TABLES` " +
               "WHERE ddl LIKE '%" + staryId + "%'",
        useLegacySql: false
      }, BQ_PROJECT_ID);
    } catch (e) {
      console.warn("Pominięto zbiór " + dsId + ": " + e);
      return;
    }
    (res.rows || []).forEach(function (row) {
      var tabela = row.f[0].v, ddl = row.f[1].v;
      znaleziono++;
      var nowyDdl = ddl
        .replace(/^CREATE (EXTERNAL TABLE|VIEW)/, "CREATE OR REPLACE $1")
        .split(staryId).join(nowyId)
        .replace(/gid=(\d+)/g, function (m, g) { return mapaGid[g] ? "gid=" + mapaGid[g] : m; });

      console.log("=== " + dsId + "." + tabela + " ===\n" + nowyDdl);

      // Karta wskazana w sheet_range musi istnieć w nowym arkuszu
      var mZakres = ddl.match(/sheet_range\s*=\s*"([^"!]+)/);
      if (mZakres && !nowy.getSheetByName(mZakres[1])) {
        console.error("POMINIĘTO " + dsId + "." + tabela + ": w nowym arkuszu brak karty '" + mZakres[1] + "'");
        return;
      }
      if (/gid=/.test(ddl) && Object.keys(mapaGid).length === 0) {
        console.warn("Uwaga: URI zawiera gid, a nie udało się zmapować kart – sprawdź ręcznie.");
      }
      if (!TRYB_TESTOWY) {
        try {
          BigQuery.Jobs.query({ query: nowyDdl, useLegacySql: false }, BQ_PROJECT_ID);
          console.log("PRZEPIĘTO: " + dsId + "." + tabela);
        } catch (e) {
          console.error("BŁĄD przepinania " + dsId + "." + tabela + ": " + e);
        }
      }
    });
  });

  console.log(znaleziono === 0
    ? "Nie znaleziono w BigQuery żadnych tabel czytających ze starego arkusza."
    : (TRYB_TESTOWY ? "TRYB TESTOWY – nic nie zmieniono. Znaleziono: " + znaleziono +
                      ". Ustaw TRYB_TESTOWY = false i uruchom ponownie."
                    : "Zakończono. Przetworzono tabel: " + znaleziono));
}

// Wpisuje formuły ze starej karty do nowej – tylko w komórkach, które mają formułę,
// grupując sąsiednie komórki w wierszu i robiąc przerwy, żeby nie przeciążyć usługi.
function odtworzFormuly(src, dst) {
  var lastR = src.getLastRow(), lastC = src.getLastColumn();
  if (lastR === 0 || lastC === 0) return;
  var formuly = src.getRange(1, 1, lastR, lastC).getFormulas();
  var obecne = dst.getRange(1, 1, Math.min(lastR, dst.getMaxRows()), Math.min(lastC, dst.getMaxColumns())).getFormulas();
  var licznik = 0;
  for (var r = 0; r < formuly.length; r++) {
    var c = 0;
    while (c < lastC) {
      if (!formuly[r][c]) { c++; continue; }
      var start = c;
      while (c < lastC && formuly[r][c]) c++;
      var odcinek = [formuly[r].slice(start, c)];
      var obecnyOdcinek = (obecne[r] || []).slice(start, c);
      if (obecnyOdcinek.join("\u0001") !== odcinek[0].join("\u0001")) {
        dst.getRange(r + 1, start + 1, 1, c - start).setFormulas(odcinek);
        licznik++;
        if (licznik % 200 === 0) { SpreadsheetApp.flush(); Utilities.sleep(500); }
      }
    }
  }
  if (licznik) console.log("Odtworzono formuły: " + src.getName() + " (" + licznik + " zakresów)");
}
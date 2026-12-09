# Amazon-Bestelldetails zu Abbuchungen

Stand: 2026-12-09 · Status: Entwurf, Parser wartet auf echten Datenexport

## Warum

Amazon-Abbuchungen tragen nur "Amazon" und eine Bestellnummer. Die richtige Kategorie
(Amazon Bo, Family, Katzen, Kids, …) hängt aber am Produkt bzw. Empfänger. Heute muss
man dafür jede Bestellung bei Amazon nachschlagen. Rückstand: **1018 offene
Amazon-Abbuchungen** (2024-07 bis 2026-11), davon 1015 mit Bestellnummer, 102 Gutschriften.

## Ziele

1. Amazon-Datenexport ("Meine Daten anfordern") importieren: Bestellpositionen mit
   Bestellnummer, Bestelldatum, Titel, Menge, Preis, Versandadresse, Status.
2. Abbuchungen über die Bestellnummer im Verwendungszweck mit den Positionen verknüpfen.
3. **Automatische Kategorie nach Versandadresse.** Start-Regel:
   Adresse enthält "Boris Collum" → Abbuchung = `Amazon Bo`, Gutschrift = `Amazon Bo Erstattung`.
   Weitere Adress-Regeln später in den Einstellungen pflegbar.
4. Im Transaktions-Editor bei Amazon-Abbuchungen: Liste der Positionen (Titel, Menge,
   Preis), Versandadresse, Bestelldatum, Bestellsumme. Dazu Link "Bei Amazon öffnen" →
   `https://www.amazon.de/your-orders/order-details?orderID=<id>` (auch wenn keine Exportdaten vorliegen).

## Nicht-Ziele

- Live-Scraping der Amazon-Seite (Ansatz B, ggf. später).
- Automatische Kategorie nach Produkt (z. B. per KI). Nur Anzeige; Nutzer wählt selbst.
- Automatisches Aufteilen einer Bestellung in Splits pro Position.

## Anti-Ziele (wäre ein Fehlschlag, auch wenn es technisch läuft)

- Bereits kategorisierte oder manuell bearbeitete Abbuchungen werden überschrieben.
- Ein späteres `reResolve` macht die Amazon-Zuordnung wieder rückgängig.
- Re-Import desselben Exports erzeugt doppelte Positionen.

## Fakten aus den Daten

- Verwendungszweck beginnt mit der Bestellnummer, Formate gesehen:
  `028-5859406-5176319 Amazon.de …`, `302-3202484-3823528 AMZN Mktp DE …`,
  `P02-4053966-0212333 amzn.com/pmts …` (P02 = vermutlich Amazon Pay bei Fremdhändlern,
  wohl nicht im Retail-Export).
- 487 von 2865 Bestellnummern kommen in mehreren Transaktionen vor (Teillieferungen,
  Erstattungen). Abbuchungsbetrag ≠ Bestellsumme ist also normal.
- Kategorie-Modell: `transactions.payee` und `transactions.category` tragen beide den
  Kategorie-Namen (z. B. "Amazon Bo"). Kategorien `Amazon Bo` und `Amazon Bo Erstattung`
  existieren.

## Ansätze

| | Ansatz | Trade-off |
|---|---|---|
| **A (gewählt)** | Datenexport importieren + Link zur Bestellseite | Robust, offline, deckt den Rückstand komplett. Neue Bestellungen erst nach nächstem Export (alle paar Monate neu anfordern). |
| B | A + Live-Abruf fehlender Bestellungen über eingeloggten Playwright-Browser | Sofort aktuell, aber Captcha/2FA/Seitenänderungen machen es fragil; deutlich mehr Aufwand. |
| — | Nur Scraping | Verworfen: >1000 Seitenabrufe scheitern an Bot-Erkennung. |

Gewählt: **A**, vom Nutzer bestätigt. B bleibt als spätere Erweiterung möglich.

## Design

**Daten**
- Neue Tabelle `amazon_order_items`: orderId, orderDate, productName, quantity,
  unitPriceCents, totalCents, shipAddress, status, source (Dateiname), importedAt.
  Re-Import: alle Positionen der im File enthaltenen orderIds ersetzen (idempotent).
- Neue Tabelle `amazon_address_rules`: matchText (contains, case-insensitive),
  debitCategory, creditCategory, active. Seed: "Boris Collum" → Amazon Bo / Amazon Bo Erstattung.

**Import**
- Upload in der App (ZIP direkt oder die einzelnen CSVs). Parser liest die
  Bestellverlauf-CSV; Spaltennamen werden **anhand des echten Exports** festgelegt.
- Vorschau wie beim Bank-Import: Anzahl Bestellungen/Positionen, wie viele Abbuchungen
  verknüpft werden, wie viele per Adress-Regel eine Kategorie bekämen. Dann bestätigen.

**Zuordnung**
- Bestellnummer per Regex aus `purpose` (`\b[0-9A-Z]\d{2}-\d{7}-\d{7}\b`).
- Adress-Regel greift nur bei Transaktionen mit `category IS NULL` (bzw. `needsReview`)
  und `resolvedBy != 'manual'`. Setzt payee + category, `needsReview = false`,
  `resolvedBy = 'amazon'` (neuer Wert).
- `reResolve` muss `resolvedBy = 'amazon'` behalten, solange Mapping/Regeln die Zeile
  nicht selbst sauber auflösen (analog zur bestehenden Behandlung von `'ai'`).
- Beim Bank-CSV-Import: neue Amazon-Abbuchungen ebenfalls gegen vorhandene
  Exportdaten + Adress-Regeln prüfen.
- Bestellungen mit mehreren Versandadressen: keine Auto-Zuordnung, nur Anzeige.

**Anzeige (TxEditor)**
```
Amazon-Bestellung 028-5859406-5176319 · 12.11.2026      [Bei Amazon öffnen ↗]
Versand an: Boris Collum, …
  1× USB-C Kabel 2m ……………………………… 9,99 €
  2× Katzenstreu 10l ……………………………… 23,98 €
Bestellsumme 33,97 € · diese Abbuchung 9,99 €
```
Ohne Exportdaten: nur Bestellnummer + Link.

**Einstellungen**
- Abschnitt "Amazon": Export-Upload, Liste der Adress-Regeln (anlegen/bearbeiten/löschen),
  Stand des letzten Imports (jüngstes Bestelldatum).

## Annahmen / meine Calls (bitte prüfen)

- Digitale Käufe (Kindle, Video) haben keine Versandadresse → werden angezeigt, aber nicht
  automatisch zugeordnet. Die Digital-CSV wird mitgelesen, falls Spalten passen.
- Erstattungen werden über dieselbe Bestellnummer erkannt (positiver Betrag → creditCategory).
- Der Export deckt nur das eigene Amazon-Konto ab; Bestellungen anderer Konten bleiben
  manuell.

## Offen für die Umsetzung

- Exakte Spaltennamen und Datei-Layout des Exports (sobald da).
- Ob Positionen einer Teillieferung der passenden Abbuchung zugeordnet werden können
  (z. B. über Versanddatum/Betrag) — Nice-to-have, Hervorhebung reicht.
- Platzierung/Styling im Editor im Stil der bestehenden Komponenten.

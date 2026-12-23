# Open questions for the user: Phase 3

Kept by the orchestrator, the same way as `docs/open-questions-phase2.md`. Every item has a default already built; nothing waits on an answer. Answers go to `docs/decisions.md`, and anything that changes code becomes a unit.

## A. Behaviour to decide

1. **Agreed time is still entered in Eastern (3.0).** The form says "Enter it in US Eastern time (ET), wherever you are." and previews the typed time in the lead's zone and in yours. Keep, or enter it in the lead's zone when that is known?

## B. Workers' judgement calls: confirm or change

2. **Split states use their main zone (3.0):** TX → CT (El Paso is MT), FL → ET (the western Panhandle is CT), IN/KY/MI → ET, TN/KS/NE/ND/SD → CT, ID → MT (the north is PT), OR/NV → PT, AK → AKT. The rule puts the address state first, so an El Paso address with a 915 phone shows CT.
3. **Area codes that span two zones are left out (3.0),** so a lead with no usable address and one of these shows "Lead's time unknown": 850/448, 812/930, 270/364, 308, 605, 208/986, 807. All of South Dakota and Idaho is unknown unless the address has the state. Canadian 250 and 709 cover small areas on another zone.
4. **Arizona is labelled "MST" (3.0),** not "MT", since it has no daylight saving.
5. **Layout (3.0):** in the Interested and Organizations tables the lead's time is the first line and your time a smaller muted second line; board cards, the Today rail and Next up use one line ("9:30 AM CT · your time 8:30 PM PKT"). Today's rail is still laid out on Eastern hours, with the Eastern time as a ruler on the left.
6. **Before hydration (3.0)** the clocks show "--:--" and the minute can show up to 15 seconds late, the same as the top-bar clock.

## C. Real-world checks (staging or production)

7. Open a lead with a full US address on your phone and on desktop: "Lead's time … · City, ST" and "Your time … PKT" side by side, both ticking; a lead with no address and no phone shows "Lead's time unknown".

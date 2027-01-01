# Odometer Correction Plan

Date: 2026-12-17
Scope: Car trips with wrong odometer submissions.

## Finding

- CAR-202612-0057 (assignment 98fd9d39) was assigned to vehicle 4E2241 (driver Lay Win).
- The driver actually used vehicle 9F1213 and submitted 9F1213's odometer: 342,646 -> 342,668 km.
- This value was recorded under 4E2241, so 4E2241.currentMileage became 342,668 km.
- 4E2241's real odometer progression is around 235,xxx km (last real return 235,470 km on 2026-12-17 05:21).

## Impact

- 4E2241 cannot be dispatched normally because currentMileage (342,668) is far above its real odometer.
- 9F1213's Dec 17 usage is not recorded under its own vehicle.
- 4E2241 Dec 14 READY submission (235,359 km) was rejected because the system saw a wrong last return of 342,444 km.

## Correction Plan

1. Revert CAR-202612-0057 odometer on 4E2241 from 342,646/342,668 to the real 4E2241 value (minimum 235,470+ km, to be confirmed from the dashboard photo).
2. Set 4E2241.currentMileage back to the real value (235,470 or confirmed reading).
3. If 9F1213 was actually used on Dec 17, record its trip (342,646 -> 342,668 km) under 9F1213 with the correct request/assignment.
4. Accept the previously rejected 4E2241 READY submission of 235,359 km (Dec 14) after the baseline is corrected.
5. Re-check 9F1213's pending READY submissions (235,471 / 180,425 / 180,395 km) and record the correct value (342,593+ km).
6. Verify monotonic odometer progression for both vehicles after correction.
7. Add an audit note: driver used the wrong car for CAR-202612-0057.

## Verification

- 4E2241 progression should stay around 235,xxx km.
- 9F1213 progression should stay around 342,xxx km.
- No assignment should have a start odometer below the vehicle's last recorded return.

# SIM live website review — 2026-11-30

Status: review only; no application changes authorized by this document. Target: https://arbiterforge.com/SIM/. Method: review-live-website v1.0.0, black-box user-facing UI and normal downloads. Fictional demo and disposable REVIEW-1130 records only. Repository access is for delivery, not diagnosis.

## Executive decision

Prioritize trustworthy analytical scope, then workspace geometry and owner-review ergonomics. Preserve contextual creation, draft protection, Undo/Redo, scenario separation, search and saved-view behavior. No evidence supports a renderer rewrite or a claim of data loss.

## Findings and work packages

### SIM-UX-01 | P1 | Misleading dependency-path empty state

Observed: select Chat (Enterprise) in the fictional demo. Its Connections list records Identity and DNS. With foundational links hidden, Assessment > Decision views > Dependency paths reports “No services recorded in this direction.” Enable Show foundational links (78) and repeat: two dependencies appear. Evidence checkpoints C22–C23. This establishes scope-dependent wording, not a wrong underlying dependency calculation.

Impact: a modernization analyst may mistake hidden relationships for absent records.

Acceptance:

- Distinguish no recorded relationships from no relationships in current scope.
- Display active exclusions and a direct action to reveal excluded relationships.
- Regression fixture with two foundational providers: hidden scope reports zero visible and two excluded; enabled scope shows both.
- Preserve filter intent, direction, scenario context and existing dependency counts. Test genuine empty and mixed visible/hidden cases.
- Do not silently change the analytical scope.

### SIM-UX-02 | P2 | Comparison controls consume the map

Observed at 1363 × 936 desktop viewport: choose Compare: Shared planning hub, expand “3 proposed changes across the scenario”, then Fit map. Drawing area measured 170 CSS px high expanded versus 350 collapsed. An earlier measurement of the map region was approximately 195 px; region and drawing area are different measures. Comparison shows 92 recorded / 91 proposed services and 93 representations. Collapsing the list is a workaround.

Acceptance:

- Use a bounded, independently scrolling change list, drawer or other compact arrangement.
- Keep the map and its controls usable when the list is expanded; proposed regression target: at least 300 CSS px drawing height at the observed viewport.
- Retain change selection, keyboard access, map fit, legend and comparison semantics.
- Test narrow and short windows and longer scenario lists; avoid page-wide overflow.

### SIM-UX-03 | P2 | Owner review primary action buried

Observed: Assessment > Prepare owner review; select the team scope with 74 services. The primary Prepare and save review base action was more than 7,600 CSS px down the page, after service cards (C49). The action was reachable via scrolling/automation; this is not a proven inaccessible button.

Acceptance:

- Keep the primary action and scope summary reachable without traversing all cards.
- Provide compact service inventory with progressive disclosure and search/filter if appropriate.
- Test 0, 1, 74 and larger bounded fixture counts, keyboard traversal and short viewport.
- Preserve mandatory saved-base safeguard: no owner-review distribution without a valid saved base. Never bypass this gate to improve convenience.

### SIM-UX-04 | P2 | Closed inspector reopens on view switch

Observed: in Compare, close inspector; switch View to As-Is. Inspector returns (C30). Existing selection may be retained, but panel visibility is not respected.

Acceptance:

- Preserve explicit closed/open preference across As-Is, To-Be and Compare transitions.
- Retain valid selection without forcing the inspector open.
- Explicit record selection or Edit may open it; document this behavior and test stale selection.
- Check keyboard focus and map geometry after transition.

## Follow-up investigations, not confirmed defects

- Native rename dialog blocked the connected browser. Cloud Save file returned Could not save; file-system/browser support was not established. Test on supported real browsers, including Save As, reopen, recovery and cancellation. Do not infer data loss or application root cause.
- Data issues dialog keyboard containment was exercised but a complete assistive-technology audit is not established. Verify focus entry, wrap, Escape and return focus.
- CSV templates were discoverable and Networks template downloaded. Invalid-kind and valid two-network fixtures were prepared; completed import/rejection/Undo results are not established in this record.
- Test responsive breakpoints, larger synthetic datasets, and comparable repeated performance runs. No validated latency percentile or capacity ceiling is available.

## Coverage and evidence ledger

| Journey                                   | Status                    | Evidence / limit                                                                          |
| ----------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------- |
| Empty dataset and network creation        | Verified                  | Required-field check and synthetic network creation                                       |
| Service creation with inline organization | Verified                  | Network context retained; Create and use exercised                                        |
| Draft cancellation and record editing     | Verified                  | Discard, apply, Undo and Redo; Unicode text retained                                      |
| Demo map search and dependency trace      | Verified                  | 7 networks, 92 services, 112 dependencies; selected record readable                       |
| Decision view scope                       | Verified finding          | C22–C23; hidden versus visible foundational links                                         |
| Scenario comparison and proposal          | Exercised                 | Reversible retirement proposal and Undo; geometry finding                                 |
| Inspector state                           | Verified finding          | C30                                                                                       |
| Saved views                               | Verified in session       | C39–C42; named view inventory and restoration; persistence across reload not established  |
| Assessment HTML and inventory JSON        | Verified at content level | Downloads succeeded; tested scope/records checked; independent active runtime not claimed |
| Owner review                              | Partial                   | C47–C50; long preview; saved-base gate preserved; full distribution blocked               |
| Native dataset save/reopen                | Blocked                   | Browser native dialog/file save limitations; not attributed to application                |
| CSV import                                | Partial                   | C64–C66; template downloaded; final import result unavailable                             |
| Accessibility                             | Partial                   | Keyboard checks only; no conformance claim                                                |
| Mobile and performance                    | Not established           | Viewport control timeout; no comparable repeated timings                                  |

Evidence checkpoint IDs identify session observations, not attached raw trace files. This document retains the observed values and reproduction steps; raw screenshots and download bytes are not included in this PR.

## Adjudication and implementation order

Conservative adjudication: scope wording is a confirmed misleading presentation, not proof of a calculation error. Comparison region and actual drawing area are distinguished. Long preview is a workflow cost, not proven unreachable action. Save and native dialog failures remain environment-blocked. Existing features are not relabeled as missing. A complete independent challenge report is not included; obtain fresh reproduction before implementation.

1. SIM-UX-01 independently, with known-answer dependency fixtures.
2. SIM-UX-02 and SIM-UX-04 together if they share workspace state; otherwise separate changes.
3. SIM-UX-03 with saved-base regression coverage.
4. Investigate blocked workflows on supported browsers before opening defect tickets.

CLI agents: read repository guidance after approval, reproduce each approved finding against the current build, inspect implementation only then, add regression tests, make bounded changes, and provide before/after evidence. Do not change schema or analytical semantics merely to fix presentation. No merge or application implementation is part of this review PR.

## Skill test drive

The recovered v1.0.0 archive checksums passed; 99 unit tests and 27 repair probes passed. Live SIM use demonstrates positive coverage of several ordinary journeys, unlike the earlier blocked local fixture. It does not certify the skill across browsers or products. Native dialog handling, portable evidence capture, and explicit checkpoint-to-report mapping remain important improvements. Full clean save/reopen, CSV import, mobile and performance gates are not established. No claim of full front-to-back completion is made.

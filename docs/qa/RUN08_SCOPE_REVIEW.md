# RUN-08 scope review: PTI change

**Status:** EXCLUDED FROM GATE — NOT CERTIFIED (owner approved 2026-12-16). The scenario and its evidence remain in the 20-scenario QA matrix; it is not a PASS.

## Evidence reviewed

- `e2e/industrial/run-catalog.cjs` lists RUN-08 as “Cambio de PTI” and `NOT EXECUTED`, with expected compatibility, quantity, and output genealogy checks.
- `e2e/industrial/run06-07-08-12-executors.cjs` deliberately assigns RUN-08 no route and fails closed when the application has no PTI-change operation.
- `e2e/industrial/run06-07-08-12-executors.test.cjs` asserts that RUN-08 does not mutate data without that application contract.
- The inspected extrusion routes provide `POST /queue/switch` for queue/formula priority and `PUT /pti-products/:id` for catalog administration. Neither is a production-time PTI-change operation. RUN-08 must not substitute either action.
- `QR_FIRST_FUNCTIONAL_SPEC.md` contains no approved production-time PTI-change flow. The engineering readiness and QR-First rules require operational state and compatibility decisions to remain in the backend.
- The QA master report includes RUN-08 in the 20-scenario matrix, but the reviewed repository contains no separate approved requirement, RFC, workflow contract, actor/permission definition, or acceptance criteria for changing PTI during an active run.

## Scope assessment

The available evidence establishes that RUN-08 is a QA scenario, but does not establish whether it is part of the approved product scope or a hypothesis added while designing the test matrix. The lack of a route is not proof that the scenario is out of scope. The owner has directed that RUN-08 remain uncertified and that no operation be invented.

## Original proposal before owner decision

Historical proposal (superseded by the owner decision below): exclude RUN-08 from the blocking release gate while retaining it in the QA matrix as **EXCLUDED FROM GATE — NOT CERTIFIED**. The approved decision is recorded below.

If RUN-08 is in scope, the owner must provide the approved operation contract before implementation or execution: affected entity/state, authorized actor and permission, visible UI action or API route, compatibility outcome, quantity rules, and genealogy acceptance criteria.

## Version history and provenance — 2026-12-15

- `git log --all --no-ext-diff --no-textconv --format='%h %ad %s' --date=short -- docs/qa/QA_MASTER_REPORT.md QR_FIRST_FUNCTIONAL_SPEC.md` identifies commits `28a8123`, `71ccf38`, and `ccb281b`. Searching all reachable history for the exact phrase `Cambio de PTI` in those files returned no commits. Searching the committed `HEAD` tree under `docs` and the functional spec for `RUN-08` or that phrase returned no matches. The current QA report has the scenario, but is modified locally.
- `git ls-files --error-unmatch e2e/industrial/run-catalog.cjs` reported that the file is not tracked. Its scenario steps and compatibility/quantity/genealogy assertions therefore describe the current local QA design. They do not establish an approved product requirement.
- The functional spec confirms compatible PTI consolidation on a rack and preserves compatibility, formula, inventory, and traceability rules. It does not specify a change of PTI during an active run. The functional contracts document catalog management and production routes. The inspected queue switch and PTI catalog update are distinct operations.
- The Git search covers reachable local history and the exact phrase used. An external signed acceptance record or a differently named requirement could still exist. No such approval was identified in the reviewed sources.

## Owner decision — 2026-12-16

The owner authorized excluding RUN-08 from the release gate because the reviewed evidence identifies no contractual requirement or approved production-time PTI-change flow. Preserve the scenario, original acceptance criteria and evidence in the QA matrix as **EXCLUDED FROM GATE — NOT CERTIFIED**. Do not count it as PASS or develop functionality solely for this scenario. At the time of this decision, the release gate required the other 19 runs with their existing acceptance criteria unchanged; the later RUN-14 decision changes the gate total to 18. If the client later requests PTI changes during a run, handle that as an independent, formally specified requirement. Approval provenance: explicit owner authorization in the conversation on 2026-12-16. No database operation or publication was performed for this decision.

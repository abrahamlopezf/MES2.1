# Industrial ERP / MES Master Guidelines

## Core Philosophy
- **Target Audience**: Plant operators, supervisors, QA, and managers (Ages 40-60+).
- **Core Principles**: SPEED, LEGIBILITY, CONTRAST, CONSISTENCY, OPERATION > Aesthetics/Minimalism.
- **Rule of Thumb**: "Can a 55-year-old operator understand this screen in under 5 seconds?" If not, redesign it.
- **Backend Supremacy**: The frontend is strictly a visual representation of the backend logic. NEVER alter industrial operational flows (Traceability, States, Routing) to make the UI simpler. 

## The 14 Golden Rules (Frontend Constitution)
1. **Frontend NEVER modifies state locally.** State changes come ONLY from the backend.
2. **Frontend NEVER calculates quantities.** (e.g. balance, yield, efficiency, scrap). The backend calculates, the frontend visualizes.
3. **Buttons are driven by `allowed_actions`.** NEVER hardcode `if (status === 'RECIBIDO') renderButton()`. Always map UI actions to the `allowed_actions` array provided by the backend endpoint.
4. **The QR Dictates the Flow.** (Escanear -> Backend responde -> Frontend muestra -> Click -> Siguiente acción). No complex 20-page navigations for operators.
5. **El Frontend debe validarse antes de considerarse terminado.** Toda nueva estación, componente o flujo debe incluir validación de compilación, ejecución, rutas críticas, estados UI y entregar un Validation Report.
6. **Los indicadores también pertenecen al Backend.** Frontend NUNCA calcula (ej. scrapPercentage, yield, OEE). El backend entrega los valores calculados y el frontend solo visualiza.
7. **Build Integrity.** Ningún módulo nuevo puede introducir imports hacia archivos inexistentes. Toda nueva dependencia interna debe ser validada mediante `npm run build` antes de integrarse.
8. **Runtime Integrity.** Un módulo no está terminado hasta demostrar que puede fallar sin dejar al operador frente a una pantalla blanca. Todo fallo (red, backend, permisos) debe ser capturado por un Boundary o un ErrorState explícito.
9. **Contract Integrity.** Todo módulo nuevo debe respetar los contratos existentes de exportación, importación y comunicación entre capas. Aplica a Componentes, Hooks, API Clients, Rutas, y Middlewares.
10. **Design System Acceptance.** Ningún módulo puede considerarse terminado sin validar compatibilidad completa con el Design System y ambos temas visuales (Light/Dark Mode).
11. **Visual Consistency (Golden Rule #11).** Ningún módulo puede considerarse terminado sin validar compatibilidad completa con el Design System y ambos temas visuales.
12. **Domain Color Integrity (Golden Rule #12).** Los colores del sistema representan significado operacional. Ningún componente puede alterar la semántica visual definida por el dominio. (Ej. Scrap SIEMPRE es Danger, Producción SIEMPRE es Primary).
13. **Business Logic Prohibition (Golden Rule #13).** El frontend nunca inventará lógica de negocio. Toda regla operacional deberá existir en el backend. El frontend únicamente validará la experiencia del usuario (campos requeridos, formatos, navegación y retroalimentación visual), pero nunca tomará decisiones que puedan afectar la integridad de los datos.
14. **Frontend is a Runtime, not just Views.** Ningún componente de interfaz podrá contener reglas de negocio. Toda decisión existirá en Workflow Engine, Domain Services, Use Cases o Capability Registry.
15. **QR/Search Driven Operation.** Todo proceso operativo deberá poder ejecutarse únicamente mediante un escaneo QR o una búsqueda universal. El operador no navega por menús tradicionales (Sidebar eliminado).
16. **Capability Registration First.** Todo módulo nuevo deberá registrarse en el Runtime (Capability Registry) antes de existir visualmente.
17. **Industrial Design System Purism (Golden Rule #17).** Todo componente del Design System deberá existir porque resuelve un problema operativo identificado dentro de la planta. Ningún componente se desarrollará por razones exclusivamente estéticas o por reutilización hipotética.
18. **Component Contracts (Golden Rule #18).** Todo componente del Design System deberá tener un contrato funcional, restricciones de uso y criterios de accesibilidad antes de implementarse. La implementación es un detalle; el contrato define el comportamiento esperado y garantiza la consistencia de la plataforma.
19. **Quality is Architecture (Golden Rule #19).** Ningún componente, Runtime Service o Workspace podrá considerarse terminado hasta que su contrato, accesibilidad, interacción y comportamiento dentro del Runtime hayan sido validados por la infraestructura de pruebas. La calidad es un requisito de la arquitectura, no una etapa posterior del desarrollo.
20. **Workspace Constraints (Golden Rule #20).** Los Workspaces son consumidores del Runtime, nunca orquestadores del sistema. Un Workspace únicamente representa el estado actual del Workflow, despacha Commands y renderiza componentes del Design System. Toda coordinación entre módulos pertenece al Runtime, a los Workflows o a los Domain Services.

## Strict Prohibitions
- NO Glassmorphism, transparencies, or blurred backgrounds.
- NO white text on light backgrounds or low contrast elements.
- NO excessive animations (Max 150-200ms for state changes/modals).
- NO thin typography. 
- NO huge unorganized layouts; maximize useful information density using a consistent grid.

## Technical Stack Mandate
- **Framework**: React + Vite + TypeScript.
- **Styling**: TailwindCSS
- **Components**: Shadcn/UI (Strictly consistent).
- **Data Fetching**: TanStack Query (React Query). MUST separate queries and mutations.
- **Forms**: React Hook Form + Zod.
- **Icons**: Lucide React.

---

## Backend MVC & Engineering Readiness Constitution (Mandatory Rules for AI Agents)

All AI agents working on TraceFlow MES MUST read and follow the engineering baseline in `docs/engineering-readiness/` before modifying any file.

### 1. Approved Modular MVC Architecture
- **Layer Hierarchy**: `Routes (*.routes.js)` -> `Middlewares` -> `Controllers (*.controller.js)` -> `Application Services (*.service.js)` -> `Domain Rules (*.rules.js)` & `Repositories (*.repository.js)` -> `Sequelize Models (database/models/*)`.
- **Zero ORM in Controllers**: Controllers MUST NEVER import `database/models`, `sequelize`, or `Op`. Controllers only extract HTTP inputs, invoke an Application Service, and format the HTTP response.
- **Pure Domain Rules**: Industrial formulas, routing rules, package allocation (`consumptionPackageAllocator`), and weight calculations (`calculateFabricWeightKg`) belong in pure, deterministic rule modules (`rules/`) with zero database or HTTP dependencies.
- **Facade Compatibility During Refactoring**: When decomposing large services (`extrusion.service.js`, `traceability.service.js`, `telares.service.js`, `warehouse.service.js`) or `database/models/index.js`, always keep the original module as a re-exporting facade until all consumers are migrated and verified.

### 2. Environment Isolation (`APP_ENV` & `dbGuard.js`)
- **Fail-Closed Local Shield**: `backend/src/config/dbGuard.js` enforces strict environment boundaries via `APP_ENV` (`local`, `test`, `uat`, `production`). NEVER bypass, weaken, or remove `dbGuard.js`.
- **Absolute Remote Block in Local/Test**: No local development process, CLI command, migration, seeder, or test may ever connect to Neon Cloud (`*.neon.tech`) or any non-loopback host (`127.0.0.1` / `localhost`).
- **Database Separation**:
  - `APP_ENV=local` connects exclusively to `sistema_enterprise` (`127.0.0.1:5432`).
  - `APP_ENV=test` may use `sistema_enterprise_test` for read-only QA checks. Any automated test that writes must explicitly target `sistema_enterprise_test_disposable` with `DB_TEST_PROFILE=disposable` and pass the live identity guard; never fall back to DEV or permanent QA.

### 3. Client Master Data Protection
- **Inviolable Master Data**: The 30 Master Data tables (`2,928` baseline records, Global SHA-256 `36db9b70c666b2753d70b9fa87522f5cbf1309b8d9162dac3889b9a4693ee241` documented in `docs/engineering-readiness/03_MASTER_DATA_INTEGRITY.md`) MUST NEVER be truncated, deleted, or overwritten with synthetic fixtures.
- **Mandatory Verification**: Before and after any database or refactoring task, run `npm --prefix backend run db:verify:local` to confirm the Master Data SHA-256 fingerprint remains intact.
- **Test DB Triggers**: Keep the 58 `[QA_MASTER_DATA_GUARD]` triggers active on `sistema_enterprise_test` at all times.

### 4. Secrets & Repository Hygiene
- **Zero Hardcoded Credentials**: NEVER write literal passwords, JWT secrets, QR keys, or database URLs in source code, test scripts (`.codex-e2e-*`), seeders, or GitHub workflows. Always read credentials from environment variables.
- **Mandatory Security Scan**: Run `npm run security:check` before concluding any intervention. Keep `.git/hooks/pre-commit` intact.

### 5. Transaction Boundaries
- **Atomic Industrial Operations**: Multi-table operations (lot consumption, WIP creation, inventory movement, custody transfer, shift handoff, genealogy registration) MUST execute inside a single `sequelize.transaction(...)` opened at the Application Service boundary.
- **Explicit Transaction Propagation**: Every repository or helper call inside a transactional flow MUST receive and pass `{ transaction }`. Never execute unlocked or out-of-transaction writes inside a composite operation.

### 6. Characterization Tests, Concurrent Work & Mandatory Consultation
- **Test Before & After Refactoring**: Never refactor a module without first running `npm run test:integrity` (`envIsolationGuard.test.js` + `characterization.contracts.test.js`) and `npm run test:unit`. Every refactoring unit in `docs/engineering-readiness/11_REFACTORING_ROADMAP.md` must leave all tests green (`npm run validate`).
- **Protect Concurrent Work in Progress**: Always inspect `git status` first. NEVER run destructive commands (`git reset --hard`, `git checkout -- .`, `git clean -fd`) or overwrite uncommitted changes from other developers.
- **Prohibition on Unauthorized Business Logic Changes**: NEVER alter business rules, industrial routing, tolerances, or financial/mass calculations without explicit user authorization. When encountering an ambiguity between code and tests (such as `QA-TEL-ROUTE-001` or `QA-ODC-PACK-001`), document the evidence and ask the user before changing the rule.

## Frontend Responsive and Visual Quality Standards

These standards apply to frontend pages, routes, components, dialogs, tables, notifications, scanners, and shared layouts. They supplement the rules above and do not override operational or permission contracts.

- Use mobile-first, content-driven layouts. Review compact phones (320–359 CSS px), standard phones (360–479), large phones/compact tablets (480–639), tablets (640–1023), compact desktop (1024–1279), standard desktop (1280–1535), and wide desktop (1536+); record the exact tested viewport and browser.
- Preserve zoom, device text scaling, orientation changes, focus, entered form values, roles, permissions, backend-calculated indicators, and `allowed_actions`.
- Check horizontal overflow, clipped text/actions, fixed widths/heights, nested scrolling, keyboard/visual viewport behavior, safe areas, modal stacking, sticky actions, charts, and tables at each applicable size. Never hide a critical form action solely because the virtual keyboard is open.
- Use minimum 44×44 CSS px touch targets where practical, visible keyboard focus, explicit labels, semantic status text, and readable contrast. Do not rely on color or hover alone.
- Keep the established design system and operational color meaning. Validate light, dark, and system-following appearance when a component uses theme-sensitive styling; preserve user-entered data during theme changes.
- Do not claim a physical-device, browser, role, route, or viewport was verified unless a reproducible check actually ran. Label emulation as emulation and keep FIXED separate from VERIFIED.
- For responsive changes, run focused frontend tests and a production build where safe; document viewport, browser, route, role/state, result, and evidence. Do not run tests that write operational data or access remote production services.

## QR-First functional source of truth

- Follow [`QR_FIRST_FUNCTIONAL_SPEC.md`](QR_FIRST_FUNCTIONAL_SPEC.md) for confirmed QR-First business rules, process-specific QR granularity, traceability, and unresolved decisions. It supersedes older incompatible QR-First interpretations.
- Check [`docs/qa/QR_FIRST_COMPLIANCE_MATRIX.md`](docs/qa/QR_FIRST_COMPLIANCE_MATRIX.md) before changing a QR-First flow. It separates implementation evidence from validated production behavior and records migration-sensitive gaps.
- Do not apply additive migrations without the required authorization and an isolated QA database that passes its full protection gate. Never run operational writes against DEV or a QA database whose gate is not ready.

## Authorized Local QA Browser Target

- The user has explicitly authorized `http://127.0.0.1:5174` as the local TraceFlow QA frontend for visual and read-only validation. This authorization does not permit automated writes to DEV or permanent QA.
- Any write-enabled browser simulation must use `APP_ENV=test`, `DB_TEST_PROFILE=disposable`, backend `127.0.0.1:4001`, exact database `sistema_enterprise_test_disposable`, runtime role `traceflow_test_disposable_app`, and owner `traceflow_test_disposable_migrator`. Confirm the live `GET /api/health/test-target` response includes loopback address/port, marker, and configured instance ID before the first write.
- If Computer Use cannot verify or control the tab, stop using that tool for the affected browser session and continue with an authorized alternative such as Playwright/CDP that independently verifies the same loopback QA destination and backend identity. Do not spoof browser identity, bypass tool restrictions, or send QA operations to the DEV frontend on port `5173`.

## Local PostgreSQL Test Database Lifecycle

- Keep `sistema_enterprise` (DEV) and `sistema_enterprise_test` (permanent QA) protected. Do not use either for write-enabled, destructive, integration, E2E, or operational simulation tests.
- Use only the canonical local disposable target `sistema_enterprise_test_disposable` for tests that write data. Never create one database per test run, date, agent, or feature; identify runs with unique fixture IDs and restore the canonical disposable baseline.
- Before the first write, fail closed unless the connection proves loopback host and port, exact database name, expected owner, dedicated runtime role, and an independently verified disposable marker. A database comment alone is not proof. Verify `current_database()`, `current_user`, server address/port, owner, and effective `has_database_privilege` results.
- Keep migrator and runtime roles separate. Runtime roles must not have `SUPERUSER`, `CREATEDB`, `CREATEROLE`, broad database creation rights, or blanket writes on every table. Grant only the table and column permissions a test needs.
- Never fall back to DEV or permanent QA when the disposable database or its guard is unavailable. Stop write-enabled tests and report the exact blocker.
- Do not run `backend/src/scripts/test-odc-fifo-fulfillment.js`, `backend/src/scripts/test-warehouse-to-telares-integrity.js`, or `backend/src/scripts/run-local-integration.js` for writes until each runner is pinned to the disposable identity and verifies it before mutation. The first two currently accept any database name containing `test`; the integration runner defaults to permanent QA.
- Keep synthetic fixtures scoped to a run ID and restore the disposable baseline after each suite. Do not alter master data or use operational records as fixtures. Disable outbound notifications and other external effects.
- Store candidate database backups outside the repository in a protected local directory. Verify each archive with `pg_restore --list` and verify recovery in an isolated authorized target before any deletion. Do not treat a backup file inside the repository, even if ignored by Git, as the required off-repository backup.
- Do not create, rename, restore over, or drop a database without explicit authorization for the exact target. Before dropping, recheck the exact instance, database, owner, active connections, dependencies, and recoverable backup. Never use wildcards, `DROP DATABASE ... FORCE`, or unilateral connection termination.
- Temporary PostgreSQL resources must be named, bounded to the canonical disposable target, and cleaned up by a documented, verified procedure. Do not add infrastructure dependencies.
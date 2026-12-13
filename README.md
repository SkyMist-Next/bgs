# Battle.net Game Service

BGS uses CommonJS on **Node.js 26.13.0**, with the supported engine range
`>=26.13.0 <27`. The lockfile was generated using its bundled npm **11.20.0**.
The Node release and stable npm package resolutions were checked on 2026-11-02.
See the [Node release index](https://nodejs.org/download/release/index.json).

## Social services

`node social.js` runs Friends, Presence, Notification, UserManager, Report and
the versioned 15595 legacy conversation extension in an isolated worker.
Friendships, invitations, notes, blocks and profiles belong to the parent
Battle.net account across its licenses. Toons represent online game accounts
and their active characters. Real names require an accepted Real ID friendship
and both accounts' opt-in; BattleTag friendships never grant real names.

The [26972 wire contract](docs/social-26972-contract.md) records native evidence
and the 15595 projection. [Integration validation](docs/social-integration.md)
exercises real SQL, Redis and RabbitMQ independently of native game acceptance.
Profiles are administered through the private admin API/CLI using `given_name`,
`surname` and `real_id_enabled` (enabled by default since migration
`20261126000000-real-id-default-on`, which also opted in existing accounts).

Rollout requires the social migrations, the sibling chart's social Deployment,
the operator's `skymist.realm.social.v1.requests` broker grant and both cores'
authenticated social bridge. The worker uses the existing client broker vhost
and a separate connection to `skymist-realms`; it has no public listener.
Realm admission and gameplay persistence keep their separate queue and health.
Do not run the new worker against a schema that has not completed migrations.

Limits are 200 friends, 100 pending invitations, 100 distinct effective blocked
parents and 1020 UTF-8 bytes per whisper. Legacy conversations allow six groups
per selected 15595 game account and twelve participants per group; they have no
message history or offline queue. Uncertain sends are not retried automatically.

## Development

```sh
nvm use
npm ci
npm run lint
npm test
npm run check:runtime
```

### Local Kubernetes with Skaffold

From this directory, use Node 26.13.0+, Skaffold 2.25.0+, Helm 3.2+/4,
Docker, and kubectl. The sibling `../bgs-chart` supplies the complete local stack.
The configuration targets context `minikube`, namespace/release `bgs-test`, and
reuses its existing database, credentials, and PVCs. It builds locally with
content-based image tags; no registry push or publisher credentials are needed.
The local Docker build uses the Minikube host network for package downloads.
Skaffold session labels are excluded from the Redis StatefulSet, including its
immutable PVC templates, so starting a development session does not restart Redis.

```sh
nvm use
npm ci
skaffold run --kube-context minikube
npm run test:local

# Rebuild/redeploy on changes and retain the release when interrupted:
npm run local:dev
# Equivalent: skaffold dev --kube-context minikube --cleanup=false

# In another terminal, for manual access:
npm run local:forward
npm run local:credentials
```

The preflight checks the existing namespace-scoped MariaDB operator, RabbitMQ
operator, cert-manager, Gateway API v1 CRDs, `bgs-test-envoy` GatewayClass, and
`bgs-local-tls` certificate Secret. Install these prerequisites separately; see
the [chart documentation](../bgs-chart/README.md). This workflow uses the existing
Envoy controller because this Minikube's Cilium does not support v1 TCPRoute.
Missing prerequisites fail before Helm changes the release.

The forwarding helper discovers Envoy by Gateway labels and binds only loopback:
frontend TLS on port 1119 and HTTPS on port 8443. For manual clients, resolve
`bgs.local` to `127.0.0.1` (for example through your hosts file) and trust the
dev CA bundle from `bgs-test/bgs-local-tls`. Export only its public CA bundle:

```sh
kubectl --context minikube -n bgs-test get secret bgs-local-tls \
  -o jsonpath='{.data.ca\.crt}' | base64 --decode > /tmp/bgs-local.crt
```

The full test verifies all five services and migration Jobs, then performs TLS
Connect/Logon, the HTTPS challenge form, rejected and successful passwords, and
VerifyWebCredentials/OnLogonComplete against real MariaDB, RabbitMQ, and Redis.
It resolves the hostname to loopback internally and verifies certificates without
requiring system trust changes. It opens temporary forwards, or verifies the
existing endpoints if both ports are already occupied. Mixed/broken forwards fail.

`test:local` creates `bgs-local@example.invalid` with one EU WoW game account and
a random password retained in Secret `bgs-test-local-account`. Repeated tests
reuse the same IDs and password; conflicting accounts are never overwritten.
Only `local:credentials` prints the password. The fixture is opt-in, separate
from migrations, and never runs during normal `npm test` or application startup.
This validates the BGS login flow, not native WoW client or worldserver acceptance.

Local validation on 2026-11-02 passed 91 Node tests, chart render/lint and server
dry-run checks, and repeated full logins retaining account/game-account IDs 1/1.
The existing six migrations, credentials, and PVC bindings were preserved.

Stopping `local:forward` removes its own forwards. Always use `--cleanup=false`
with `skaffold dev` for this persistent release: Skaffold's default cleanup
uninstalls it. Do not use `skaffold delete` as a stop command. Failed upgrades
retain resources for diagnosis; inspect Jobs and the migration journal, and only
roll back to an image compatible with the existing schema. Never reset the DB
or clear migration history to recover a development deployment.

`npm ci` permits the bcrypt and microtime native installation scripts via
`package.json#allowScripts`. Their prebuilt N-API binaries are used when available;
source builds require Python 3, make, and a C++ compiler. The optional protobufjs
postinstall script is disabled; loading and encoding are covered by tests.

Startup requires MySQL, Redis with Sentinel, and operator-supplied
`config/database.json` and `config/winston.json`. Workers and Connection additionally
require RabbitMQ; REST never opens a RabbitMQ connection. Configuration uses the
existing environment variables `REDIS_SENTINELS`, `REDIS_MASTER_NAME`, `RABBITMQ_USERNAME`, `RABBITMQ_PASSWORD`, and
`RABBITMQ_SERVICE_NAME`.

```sh
npm run frontend
npm run rest
npm run service -- authentication
```

Run these commands from the repository root. In development, set
`NODE_ENV=development` and mount/provide `certs/tls.key` and `certs/tls.crt`.
The frontend uses port 1119; REST uses HTTPS port 443 in development and HTTP
port 80 otherwise. Configurations and private keys remain untracked and are
excluded from the Docker build context.

Database configuration accepts `use_env_variable`, with the legacy
`use_env_letiable` spelling retained as a fallback. The conventional key takes
precedence if both are supplied. Table names, SQL column names, model associations,
and entity-ID getters are preserved. Startup uses Sequelize `authenticate()` and
never creates or alters tables by default. The selected database configuration may
set `syncOnStart: true` only in development; other environments reject it before
opening dependencies. Its default is `false`, and non-boolean values are rejected.
Production schema creation and changes require migrations. No migration has been
executed as part of this refactor.
The existing account foreign-key migration now uses Sequelize 6's
`addConstraint(table, { fields, ... })` API with the same constraint definition.

Winston's file configuration retains destinations, levels, exception handling,
and rotation options such as `maxsize`, `maxFiles`, and `tailable`. JSON output
and timestamps default to enabled; `json: false` selects text output and
`timestamp: false` disables timestamps. Development also logs to the console at
debug level. Error messages and stacks are normalized before transport formatting.

Sequelize query tracing is disabled by default. Start a BGS process with
`BGS_SQL_LOG_FILE=/absolute/path/to/sequelize.log` to write timestamped JSON lines
to a dedicated file. Use a separate path for each process. The file rotates at
10 MiB and keeps three archives. New files are readable and writable by their
owner only. SQL can include inline values. Keep access to the files restricted.
Unsetting the variable or setting it to an empty string disables tracing at the
next restart.

Logon callbacks carry a 64-byte binary session key and the available
GameAccount regions. RealmJoin tickets use canonical platform strings; native
client numeric FourCC values such as `1466840628` are decoded to `Wn64` before
storage and when reading older cached realm-list tickets.

Client RPC input is parsed as a bounded TCP stream. Split prefixes, headers and
payloads are retained; coalesced messages are dispatched separately using their
declared payload lengths. Headers are limited to 1 KiB and complete frames to
1 MiB, with size checks before payload allocation.

## Redis Sentinel configuration and storage

All entrypoints use the same Sentinel-backed primary. Supply configuration through
the environment; never commit credentials or TLS material:

```sh
export REDIS_SENTINELS='[{"host":"sentinel-1","port":26379},{"host":"sentinel-2","port":26379},{"host":"sentinel-3","port":26379}]'
export REDIS_MASTER_NAME='bgs'
export REDIS_DB='0'
# Supply REDIS_USERNAME / REDIS_PASSWORD and, independently,
# REDIS_SENTINEL_USERNAME / REDIS_SENTINEL_PASSWORD through your secret manager.
```

`REDIS_SENTINELS` and `REDIS_MASTER_NAME` are required. Use routable Sentinel and
Redis addresses, preferably DNS names for the seed nodes. `REDIS_DB` defaults to
zero. For either prefix `REDIS` or `REDIS_SENTINEL`, `_TLS=true` enables verified
TLS; optional `_CA_FILE`, `_CERT_FILE`, `_KEY_FILE`, and `_SERVERNAME` configure
trust, client authentication, and the TLS server name. Certificate and key must
be supplied together. Plain TCP is the default. TLS files remain operator mounts.
No standalone/Cluster mode, legacy-state import, or etcd fallback is provided.

Set `WEB_AUTH_URL` to the externally reachable login base URL ending in `/`.
REST publishes it to Redis after startup dependencies succeed. Development defaults
to `https://127.0.0.1:443/bnetserver/login/`; production can instead use a URL already
published into metadata. All REST instances must publish the same external URL.
Missing web-auth configuration makes RPC Logon fail without issuing a challenge.

| Data                                            | Redis representation                                                                                               | Lifetime                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| Service hashes, login URL, realm/server catalog | Hash `/aurora/metadata`; fields are the old `/aurora/services/...` paths                                           | Persistent                                    |
| Login ticket                                    | Hash `/aurora/services/AuthenticationService/loginTickets/<ticket>` with `ticket`, `program`, optional `accountId` | 300 seconds from creation                     |
| Realm-list ticket                               | JSON string at `/aurora/services/GameUtilitiesService/realmListTickets/<hex>`                                      | 300 seconds from creation                     |
| Realm-join ticket                               | JSON string at `/skymist/v1/realms/<realm_uid>/tickets/<hex>`                                                      | 60 seconds from issue; claiming it deletes it |

Login-ticket creation and expiry are atomic. Binding an account checks that the
ticket is still live and never extends its expiry. Repeating the same binding is
idempotent; binding a different account fails. Account IDs remain decimal strings.
Verification can be repeated until expiry. A password check finishing after expiry
returns the existing HTTP 500 response and cannot recreate the ticket.

The external WoW publisher is not in this checkout. It must write these metadata
fields with `HSET /aurora/metadata <field> <value>` and remove obsolete fields with
`HDEL`, preserving the existing realm/server JSON payloads:

- `/aurora/services/AuthenticationService/WebAuthUrl`: login base URL string.
- `/aurora/services/<ServiceName>/hash`: decimal service hash; workers publish this.
- `/aurora/services/WoWService/subRegions/<id>/virtualRealms/<address>`: realm JSON.
- `/aurora/services/WoWService/subRegions/<id>/gameServers/<id>`: server JSON.

Publish a game-server record before referencing it from a realm. Use a Redis
transaction for related catalog updates. Discovery deduplicates and sorts `HSCAN`
results; it is not a transactional snapshot of concurrent publisher changes.
It scans only metadata, with a 256-entry count hint, a two-second total deadline,
and limits of 10,000 scanned records or 8 MiB. Publishers must keep this catalog
within those limits. An interrupted or oversized scan returns an error, never a
partial list. Realm-ticket population does not enter the discovery scan.
Service hashes describe capabilities; one worker stopping never deletes the shared
registration. Expiry or ownership changes for this persistent metadata are outside
this replacement.

Each process uses one primary connection, no replica reads or local cache,
a 1,024-operation limit, five-second connection attempts, and two-second operation
deadlines. Offline queuing and command replay are disabled; timed-out commands are
aborted before any later submission. A command already sent may have executed even
if its reply was lost. Startup/recovery has a 60-second budget; socket retries use
backoff with jitter capped at two seconds. Sentinel notifications trigger discovery,
with a 30-second periodic refresh to avoid overlapping slow seed discovery loops.

REST binds after initialization, so health endpoints are unreachable during startup.
Once listening, `/alive` remains 200 and `/ready` reports 200 when required dependencies
are healthy, otherwise 500. Probes have a two-second deadline and one-second cache;
a timed-out underlying probe remains coalesced until it actually finishes. Workers
and Connection also require an open, unblocked RabbitMQ connection. Dependency
failures disable new application work while admitted work drains. Redis, sustained
SQL failure, and RabbitMQ blocking have a 60-second recovery budget. Unexpected
broker loss, worker-channel loss, or consumer cancellation initiates shutdown with
a failure exit; there is no in-process AMQP reconnect or replay. A client-owned
channel failure disconnects that client.

SIGINT/SIGTERM immediately disable admission and readiness. A ten-second **total**
graceful budget covers cancellation, workload draining, and dependency closure;
one additional second bounds forced cleanup. Worker replies retain prefetch 16,
backpressure, and the existing acknowledgement behavior. RabbitMQ routing, ticket
lifetimes, RPC handlers, and protocol definitions remain compatible.

Sentinel uses asynchronous replication: recent acknowledged writes can be lost
during failover. Missing tickets fail authentication safely and the client must
retry login. Metadata must be republished if lost. Production Sentinel deployment,
persistence policy, external publisher changes, and native-client acceptance remain
operator/integration work.

```sh
npm run test:redis
```

This opt-in Linux Docker harness creates an isolated bridge network, primary,
replica, and three Sentinels; it removes only its own resources. It uses separate
test passwords, no published host ports, and Redis 8.8.0 pinned by image digest.
Override `REDIS_TEST_IMAGE` to validate another server image. The host must be able
to reach Docker bridge IPs. The harness exercises unavailable seeds, cross-client
state, expiry during password checking, concurrent account binding, primary
promotion, Sentinel loss, readiness, and absence of delayed write replay. It also
prints controlled storage performance measurements. No production deployment runs.

## Production image

```sh
docker build -t bgs:node26-validation .
docker run --rm bgs:node26-validation node scripts/check-runtime.js
```

The Debian Trixie slim dependency stage installs Python 3 and C++ build tools,
then runs `npm ci --omit=dev`. The runtime contains production dependencies and
Tini, without the compiler or development dependencies. Supply the same external
startup command and configuration/certificate mounts as before, for example
`node frontend.js`, `node rest.js`, or `node server.js authentication`.
The image defaults to `NODE_ENV=production`; override it explicitly for development.

The major compatibility changes are Express 5, Winston 3, modern AMQP and native
addons, explicit Sequelize model factories, and replacement of removed finder
methods. Sequelize remains on stable v6; [v7 is still alpha](https://sequelize.org/docs/v7/).
Unused direct dependencies were removed, including `mysql`, `uuid`, and the
application-root and promisification helpers. Express supplies the body parsers.

REST authentication preserves successful `DONE` and invalid-credential `LOGIN`
responses. Invalid/missing credential structures and malformed JSON return 400;
oversized bodies return 413, unsupported encoding/charset returns 415, and
rejected dependencies return 500 without exposing error details. Password checks
use asynchronous bcrypt. RPC authentication awaits ticket reads/writes and
listener publication; each callback channel is closed after use. Error paths
produce one logon callback. The shared protobuf loader resolves BGS imports from
`proto/`, without changing schema files or wire definitions.

## Node upgrade validation recorded on 2026-11-02 (before the Redis replacement)

- Clean `npm ci`, `npm ls --all`, active JavaScript syntax checks, and
  `npm run lint` passed under Node 26.13.0.
- All **31 tests** passed, using controlled MySQL, etcd, and AMQP substitutes.
  Coverage includes model loading and associations, both database URL keys,
  identifiers above JavaScript's safe-integer range, exact protobuf bytes,
  service hashes and method IDs, microsecond timestamps, REST/RPC authentication
  success and failure, legacy bcrypt hashes, concurrent requests, and log output.
- `npm run check:runtime` exercised native bcrypt hashing/comparison and microtime,
  loaded every production dependency, and checked models and protobuf loading.
- The multi-stage production image built successfully on Linux x64. The same
  runtime and production packaging checks passed inside the image; only this architecture is covered.
- `services/wow/realmlist.js` is an unused, incomplete stub referencing a missing
  Realm model. It is unchanged and explicitly excluded from the active-code lint
  and syntax gates. No other application JavaScript is excluded from lint.

For a controlled performance comparison, run:

```sh
node scripts/benchmark-auth.js
```

This uses real HTTP and bcrypt in a separate server process, with MySQL and Redis
substitutes. The historical measurements below predate the Redis replacement;
the storage boundary was also substituted in that run. Both cases use Node 26 and the upgraded libraries; the baseline
selects synchronous verification. One local Linux x64 run used 64 successful
logins, concurrency 8, bcrypt cost 10, and the default four libuv workers:

| Measurement                | Synchronous baseline | Asynchronous verification |
| -------------------------- | -------------------: | ------------------------: |
| Successful requests/second |                19.81 |                     70.73 |
| Login latency p95, ms      |               650.38 |                    119.54 |
| Health latency p95, ms     |               698.59 |                      2.58 |
| Event-loop delay p99, ms   |               410.52 |                     11.14 |
| Server CPU time, ms        |              3237.41 |                   3530.61 |
| Peak server RSS, MiB       |                73.76 |                     75.34 |
| Request errors             |                    0 |                         0 |

These measurements demonstrate the password-verification scheduling change in a
controlled workload. They are not a whole-stack Node 10 comparison or production
capacity acceptance. Results depend on CPU, hash cost, workload, and worker count.

## Dependency audit and remaining acceptance

After a compatible lodash lockfile refresh to 4.18.1, `npm audit` reports
**14 moderate affected packages, zero high/critical**. `npm audit --omit=dev`
reports **two moderate affected packages**: Sequelize and its transitive uuid
8.3.2 dependency, both arising from
[GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq).
Removing the unused direct uuid dependency does not remove Sequelize's copy.

Development findings include minimatch
[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)
and glob [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4),
propagated through ESLint/plugins and sequelize-cli's formatting dependencies.
These counts include affected parent packages, not distinct advisories.
The audit suggests downgrades or changes outside supported dependency ranges;
no forced upgrades, major transitive overrides, or Sequelize downgrade were applied.
Deprecated transitive dottie, uuid, and glob packages remain upstream dependencies.

The Node upgrade did not exercise a live dependency stack. The Redis-specific
validation below is separate from full MySQL/RabbitMQ integration, native-client
acceptance, and production capacity acceptance.

## Redis replacement validation recorded on 2026-11-02

- Clean `npm ci` with Node 26.13.0/npm 11.20.0, `npm ls --all`, active JavaScript
  syntax checks, and lint passed. The unfinished realm-list stub is unchanged.
- All **48 tests** and `npm run check:runtime` passed in an isolated copy using the
  repository's committed protobuf schemas. The working tree already contained
  unrelated schema edits: the original baseline had 16 failing protocol-dependent
  tests (`FNV.update expectes String or Buffer`, missing service descriptor options).
  Those edits were preserved; the current tree's protocol-dependent tests and full
  runtime check remain blocked by that schema/code mismatch. Tests do not substitute
  schemas inside the working tree or claim native-client acceptance.
- The production image builds with 150 installed production packages, Redis 6.3.1,
  and no etcd dependency. Native/dependency/model/protobuf runtime validation passes
  in that image when the committed schemas are mounted read-only; the image's own
  working-tree schemas have the same pre-existing limitation described above.
- The isolated Redis 8.8.0 Sentinel integration passed with one primary, one replica,
  and three Sentinels, including separate authentication credentials, one unreachable
  seed, concurrent account binding, expiry during password verification, primary
  promotion, readiness recovery, Sentinel seed loss, no delayed write replay, and
  shutdown of one client without deleting another client's data.
- No deployment, SQL migration, live MySQL/RabbitMQ acceptance, TLS-server acceptance,
  or native-client acceptance was performed. Dependency audit totals remain 14
  moderate affected packages, including two production packages; no high/critical
  findings were reported by the install/build audits.

A controlled storage comparison used Node 26.13.0/Linux x64 in the same original
application image (`sha256:d3b6afe516283b7f6aa42fca566bbbe916003d4f077888e9077ecc041faf8d09`),
200 operations per case, concurrency eight, 100 realm records, and 25 discovery
warmups. The old adapter ran etcd3 1.1.2 against etcd 3.5.21; the new adapter used
Redis 6.3.1 against Redis 8.8.0 through Sentinel. Redis results used the implementation
in this tree mounted read-only into the same container runtime. The temporary legacy
adapter was not added as an application dependency or compatibility path.

| Backend / workload              | Requests/s | p95 ms | Loop p99 ms | Client CPU ms | Peak RSS MiB | Errors |
| ------------------------------- | ---------: | -----: | ----------: | ------------: | -----------: | -----: |
| etcd discovery, no tickets      |     416.46 |  28.57 |       19.86 |        447.40 |       114.61 |      0 |
| Redis discovery, no tickets     |    1508.08 |   8.19 |       16.49 |        140.22 |       169.13 |      0 |
| etcd discovery, 10,000 tickets  |     585.94 |  20.39 |       16.22 |        277.10 |       217.54 |      0 |
| Redis discovery, 10,000 tickets |    1774.44 |   5.09 |       13.42 |        101.27 |       174.28 |      0 |
| etcd authentication storage     |     118.98 |  92.35 |       18.73 |       1176.36 |       220.42 |      0 |
| Redis authentication storage    |    2992.81 |   4.44 |       10.75 |         54.03 |       174.40 |      0 |

Authentication here measures ticket creation, retrieval, account binding, and
verification, excluding HTTP, SQL, bcrypt, and AMQP. The old flow performs six
storage operations plus lease management; the new flow performs four atomic/read
operations. etcd retained its default persistence while Redis persistence was
disabled in the test environment. These configurations have different durability
properties, so these numbers are a functional migration comparison, not an
equivalent-durability claim or production sizing result. RSS is the process lifetime
peak and therefore includes fixture preparation; host scheduling affects all results.
Use `npm run test:redis` for current storage measurements and separate full-stack
load/failover acceptance before production use.

## Explicit runtime dependencies and validation (2026-11-02)

This section records the earlier dependency-injection stage. Its module-level
startup and SQL synchronization were subsequently replaced by the shared server
lifecycle described below. The historical validation figures in this section refer
to that earlier working-tree snapshot.

Entrypoints own their logger, database, Redis store, and AMQP/server resources.
`require('./models')` exports `createDatabase(config, logQuery, environment)`;
importing it or a service does not read operator configuration or construct a
database. Services receive dependency objects and retain only the dependencies
they use: the base service takes `logger`; authentication takes `logger`, `models`,
`store`, and `amqpConnection`; account takes `logger` and `models`; game utilities
take `logger` and `store`; connection service and receiver take `logger`, `store`,
and `amqpConnection`. Listeners receive an AMQP connection argument. Each TCP
connection receives its logger, service hash/name, and bound owning-service callback.
There is no application-global fallback; ESLint rejects `global` and `globalThis`
in active JavaScript. The excluded realm-list stub remains unchanged.

- Node 26.13.0: lint and syntax checks passed for all 46 active JavaScript files.
- With the repository schemas, the baseline was 29 passing / 19 failing tests.
  After the refactor, 41 pass / 22 fail: the same 19 failures plus three new
  isolation tests encounter `FNV.update expectes String or Buffer` because the
  schemas lack the descriptor option consumed by the service hash code.
  The runtime check encounters the same mismatch after native/dependency/model checks.
- In temporary validation copies using only the schemas from
  `78cc15f821be50a745da77a864d2b8c548c2de72`, the baseline passed all 48 tests;
  the refactor passed all **63 tests** and `scripts/check-runtime.js`.
  Repository schemas were not changed. New coverage checks independent workers,
  model queries, callback channels, TCP dispatch, loggers, shutdown, import side
  effects, partial startup, and resources that finish opening during shutdown.
- `scripts/redis-integration.js` passed credentials, unavailable seed, cross-client
  state, expiry race, primary failover, Sentinel seed loss, no replay, and independent
  shutdown. The harness removed its test containers.

The existing HTTP/bcrypt benchmark ran three times before and after, with 64
logins, concurrency eight, cost ten, and four libuv workers. The first pair ran in
the working tree; two further pairs used the temporary before/after copies.
Medians for the asynchronous production path were:

| Measurement                |  Before |   After |
| -------------------------- | ------: | ------: |
| Successful requests/second |   75.60 |   73.22 |
| Login latency p95, ms      |  117.48 |  117.99 |
| Health latency p95, ms     |    2.48 |    1.65 |
| Event-loop delay p99, ms   |   10.92 |   10.91 |
| Server CPU time, ms        | 3351.35 | 3518.13 |
| Peak server RSS, MiB       |   59.59 |   59.59 |
| Request errors, every run  |       0 |       0 |

Synchronous-control throughput medians were 19.73 and 19.79 requests/second, also
with zero errors. Asynchronous throughput ranges overlapped (68.44–77.15 before,
72.58–77.48 after); these samples show no material regression in this controlled
workload. The benchmark substitutes SQL/Redis and does not measure RPC/AMQP
capacity. Live MySQL/RabbitMQ, native-client, and production-load acceptance remain
separate; this refactor includes no protocol repair or deployment.

## Shared server lifecycle (2026-11-02)

`servers/base-server.js` owns dependencies, readiness, startup cancellation, process
handlers, and cleanup. `ServiceServer` hosts a selected RPC service and receiver;
`NetworkingServer` hosts a plugin and its single TCP/TLS or HTTP/HTTPS listener.
The three entry points export `createServer(options)` without reading operator
configuration, opening connections, or installing process handlers on import.
Their existing npm commands remain the CLI launchers.

Constructors accept `{ config, logger, factories }` and remain inert. `start()`
returns the same promise during startup or while running. `stop(reason)` returns
the shared `closed` promise, which resolves to `{ exitCode, forced, errors }`;
passing an Error marks failure. States are `created`, `starting`, `running`,
`stopping`, and `stopped`. Startup failure goes through cleanup, and stopped
instances cannot restart. `isReady()` is asynchronous; `isAccepting()` is the
synchronous admission gate. Temporary degradation changes readiness, not state.

Independent dependencies connect concurrently within one 60-second startup
budget. `database`, `store`, and `amqp` factories receive configuration, logger,
environment, cancellation signal, and fatal-error callback. They may return
resources or promises. Resources and unresolved acquisitions remain owned after
a waiter times out; late arrivals are closed without activating the server.
Injected databases can provide `forceClose()` or a `forceDatabase` factory hook.
The default database tracks native connections so forced cleanup destroys active
MySQL sockets and rejects connections that arrive afterward.

The protected hooks are `onStart(dependencies, signal)`, `onStopAccepting()`,
`onDrain()`, and `onForceClose()`. Public methods enforce shutdown ordering:
disable admission, cancel startup, initiate listener/consumer closure, drain
admitted work and pending output, close workload resources, then close dependencies.
All cleanups are attempted even if another fails. The owned SIGINT, SIGTERM, and
unhandled-rejection handlers are installed at startup and removed during cleanup.
Programmatic `stop()` never exits the process. CLI launchers await `closed`, set
the exit status, and force process exit when forced cleanup was necessary.
Deadline and probe helpers live in `utils/deadline.js` and
`utils/dependency-probe.js`; Redis and its integration harness do not import servers.

A networking plugin implements:

| Method                | Responsibility                                                       |
| --------------------- | -------------------------------------------------------------------- |
| `initialize(context)` | Return an unbound Node server after initialization.                  |
| `stopAccepting()`     | Disable new application work on all connections.                     |
| `drain()`             | Complete admitted handlers/output and close owned sessions/channels. |
| `forceClose()`        | Terminate remaining workload resources.                              |

The context supplies connected dependencies, `isReady`, `isAccepting`, `signal`,
and `onFatal`. The contract is checked before acquiring dependencies. The networking
host attaches listener errors and tracks raw sockets, including unfinished TLS
handshakes, before binding. It starts listener closure, drains the plugin, and then
waits for listener closure. REST publishes `WEB_AUTH_URL` before listening, tracks
asynchronous authentication through completion even after client disconnect, and
retires idle HTTP connections. Connection drains local handlers, worker replies,
socket output, broker backpressure, and owned channels before shared AMQP closure.
REST/local RPC handler sets are limited to 1,024, forwarded calls to 128 per client,
and TCP queued socket output to 1 MiB; overflow rejects work or closes the client.

Validation used Node 26.13.0 and the current repository schemas. The pre-refactor
working tree passed 99 tests and runtime checks; the earlier schema incompatibility
was absent, so schema substitution was unnecessary. The refactor passed lint,
changed-file syntax checks, the complete test suite, and runtime checks. New tests
cover independent instances, repeated start/stop, partial startup, late acquisitions,
signal removal, cleanup failures, bounded probes, worker cancellation/backpressure,
real bind failures, HTTP keep-alive and disconnected clients, pending TCP replies,
stalled output, development HTTPS/TLS, unfinished handshakes, and database defaults.
The isolated Docker Sentinel integration passed credentials, unavailable seed,
cross-client state, expiry races, primary promotion, seed loss, no replay, and
independent shutdown, and removed its test resources.

```sh
npm run lint
npm test
npm run check:runtime
npm run test:redis
node scripts/benchmark-auth.js
```

The benchmark now includes the production networking wrapper in addition to the
existing synchronous and asynchronous controls. Three sequential before/after
pairs used the same 64 logins, concurrency eight, bcrypt cost ten, four libuv
workers, and controlled SQL/Redis dependencies. Medians were:

| Measurement                | Before: asynchronous REST | After: NetworkingServer + RestPlugin |
| -------------------------- | ------------------------: | -----------------------------------: |
| Successful requests/second |                     73.35 |                                76.79 |
| Login latency p95, ms      |                    120.15 |                               116.87 |
| Health latency p95, ms     |                      2.05 |                                 1.78 |
| Event-loop delay p99, ms   |                     10.86 |                                11.02 |
| Server CPU time, ms        |                   3481.20 |                              3316.23 |
| Peak server RSS, MiB       |                     59.41 |                                59.90 |
| Errors, every run          |                         0 |                                    0 |

Before/after throughput ranges overlapped (72.09–76.06 and 73.60–78.03 requests/s).
These samples show no evident regression; they do not establish a production
speedup. Controlled active HTTP shutdown completed about 1–2 ms after releasing
the admitted handler. With a 20 ms graceful test budget, stalled TCP output and
stalled authentication forced cleanup in about 21 ms. A separate measurement of
the default budgets with active HTTP and stuck SQL cleanup completed in about
11 seconds, with a failure exit status and forced cleanup.

The baseline snapshot is at `/tmp/bgs-server-refactor-baseline`, and paired
benchmark/default-shutdown evidence is at `/tmp/bgs-server-refactor-validation`
in this workspace session. Existing protobuf files/deletions and the excluded
realm-list stub were preserved byte for byte. No commit, deployment, or migration
was made. Live MySQL/RabbitMQ interruptions and worker restarts, native-client
acceptance, and production-load testing remain separate integration acceptance.

## Kubernetes deployment

Use the sibling `bgs-chart/` production/local profiles. `BGS_PORT` overrides the
application port, `BGS_TLS=true|false` controls TLS independently of NODE_ENV, and
`BGS_HEALTH_PORT` enables internal `/alive` and `/ready` probes. Set Winston
`console: true` for container logs. The chart supplies these settings.

`scripts/deploy.js bootstrap|migrate|wait` provides image-owned credential
bootstrap, serialized schema migrations, and read-only startup gating. Migration
Jobs require the chart's scoped Kubernetes service account. No runtime package
installation or Sequelize synchronization is performed.

## TLS provisioning and renewal

Production certificates are issued and renewed by cert-manager through the BGS
chart. The independent `bgs-ca` Issuer in `skymist` signs production and development
certificates. See [CA setup and development export](../infra/README.md#bgs-certificate-authority).
Patch clients to trust the public BGS CA bundle. Client CASC patching/signing is outside this repository. CA signing keys
must never be placed in BGS containers or server TLS Secrets.

Export the development files following those instructions, then provision the
existing Minikube namespace with the exported files:

```sh
npm run local:tls -- --cert /secure/dev-fullchain.pem --key /secure/dev-key.pem --ca /secure/dev-ca.pem
```

This requires OpenSSL and kubectl. It validates the key, dates, SAN `bgs.local`, and
server chain, then publishes `tls.crt`, `tls.key`, and public `ca.crt` together into
`minikube/bgs-test/bgs-local-tls`. It does not create a namespace, change system trust,
or print private material. Existing field-ownership conflicts fail without forcing.
Local preflight requires this CA bundle; login tests verify both endpoints against it.
The default chart shares this Secret between Gateway HTTPS and frontend binary TLS.

For direct Node use, set `BGS_TLS=true`, `BGS_TLS_SERVER_NAME=bgs.local`,
`BGS_TLS_CERT_FILE=/secure/dev-fullchain.pem`, and `BGS_TLS_KEY_FILE=/secure/dev-key.pem`.
Defaults remain `certs/tls.crt` and `certs/tls.key`. Set a matching `WEB_AUTH_URL`,
e.g. `https://bgs.local:443/bnetserver/login/`, and resolve that hostname locally.
The private key must be unencrypted PEM; the certificate file is leaf first, then
required intermediates. The leaf must be a current non-CA server certificate with
matching DNS SAN. No client certificates are requested; `ca.crt` is for client tooling.

File-backed Node TLS listeners check for replacements every 30 seconds. Valid
replacements activate for new connections without disconnecting established sessions.
Publish cert/key together (an atomic directory symlink switch works outside Kubernetes).
Invalid or inconsistent files retain the current identity and produce a deduplicated
error. Expired active credentials make `/ready` fail and reject new connections,
while existing sessions remain usable and `/alive` stays healthy. Valid files restore
readiness automatically when dependencies are healthy. Injected `config.tls` credentials
are static. Shutdown cancels reloads and prevents late activation.

Production enables `certificate.enabled`; cert-manager creates and renews the
mutable TLS Secret used by the frontend and Gateway. For externally managed
credentials, disable issuance and supply `gateway.frontendSecret` and
`gateway.restSecret`. Only frontend
pods mount server keys; Gateway terminates HTTPS and REST pods use internal HTTP.
After renewal, check Gateway conditions, certificate fingerprints and expiry at both
external endpoints, and each frontend replica's readiness/logs. Allow Kubernetes volume
propagation plus one polling interval; no frontend rollout is required. Verify the chosen
Gateway controller reconciles Secret updates. Monitor endpoint expiry independently,
including the Gateway. Recover by republishing the previous still-valid credentials;
CA changes require a coordinated external client trust rollout.

## Standalone administration and source-IP enforcement

Apply `20261102000000-administration.js` through the existing migration Job before
rolling out these BGS changes. The preflight reports duplicate account IDs using
the current email collation and stops before writing the migration journal. It
never merges or deletes accounts. The additive schema includes expiring bans,
canonical exact-address IP bans, global/Realm UID game-account privileges and the
standalone service's request journal/audit. Rollback does not drop these tables.

BGS checks account suspension/ban expiry at web login and credential verification,
filters blocked game accounts, verifies parent ownership at realm-ticket issuance
and use, and binds tickets to the server-generated connection UUID, account and
verified source address. Redis connection identities expire after five minutes
of inactivity and refresh when used. Database/IP-ban failures fail authentication
closed. Existing permanent ban flags retain their meaning. Realm join tickets
carry the identity and effective GM level. The sibling Legion native admission
path retrieves the Redis ticket and rechecks account ownership, bans, current
privilege and the actual socket address through BGS before entering the world.
Its remaining gameplay and startup integration is tracked in
`../operator/LEGION-INTEGRATION.md`; it is not yet an operator-ready core.

Behind Gcore Edge Proxy, which opens its own TCP connections to the frontend,
run the frontend with `BGS_PROXY_PROTOCOL=v2` and TLS. Gcore sends a PROXY v2
header with the client's address before the TLS handshake; the frontend
consumes it with a three-second header timeout and a 128 pending-header limit.
Only peers in a trusted proxy network may connect at all, and they must send
the header: missing, malformed, LOCAL and UDP headers close the connection.
Fragmented headers and coalesced TLS bytes are preserved. TLS credential reload
continues through the existing `setSecureContext` path.

The trusted proxy networks are the union of two sources:

- `BGS_TRUSTED_PROXY_CIDRS`: a JSON array of CIDRs, read at startup.
- `BGS_TRUSTED_PROXY_CIDRS_FILE`: a UTF-8 file with one IPv4 or IPv6 CIDR per
  line; blank lines and `#` comments are ignored. The frontend rereads it every
  30 seconds and applies a changed list to the next accepted connection;
  established connections are not rechecked. A missing, empty or invalid file
  keeps the last good list and logs one error until a read succeeds again. The
  chart mounts the operator's `skymist-trusted-proxy-networks` ConfigMap here.

The frontend refuses to start in v2 mode when both sources are empty or
unreadable. Direct mode is available for isolated tests; the chart defaults to
direct TLS and enables v2 only with `publicService.proxyProtocol: v2`.

REST enforces IP bans against the frontend address stored in the login ticket,
not its HTTPS peer or forwarding headers. Missing or invalid ticket addresses
fail authentication closed when enforcement is enabled. The chart keeps HTTP
proxy trust disabled. PROXY v2 applies only to the frontend; REST takes
no proxy header.
Login URLs/tickets and credential payloads are excluded from access logs.

See [standalone administration](../skymist-admin/README.md), its
[chart](../admin-chart/README.md), and its validation record for deployment order,
CLI examples, token rotation and explicit retirement of the previous admin.

IP-ban enforcement is enabled by default in standalone processes and Helm deployments.
Set `BGS_IP_BANS_ENABLED=false` or Helm `security.ipBansEnabled=false` to disable it
without deleting stored bans. Direct frontend mode requires source preservation,
verified for the target deployment; IPv4-mapped IPv6 addresses normalize to IPv4.
Frontend admission, web login, credential verification and protected RPCs recheck
bans. Deploy the application changes before enabling bans in an existing release
whose REST implementation still checks its HTTPS peer.

### Login history

`20261213000003-account-logins.js` adds `account_logins`. BGS writes one row per
successful client logon (web credential or reconnect credential, event `client`),
web login (`web`) and issued realm join ticket (`join`, with game account and
Realm UID). The address is the canonical form the IP-ban checks use; IPv4-mapped
IPv6 addresses are stored as IPv4.

`LOGIN_HISTORY_DAYS` sets the retention, 90 days when unset or empty. `0` turns
both writing and pruning off. Any other value that is not a whole number of days
up to 36500 also turns both off and logs one error at startup, so a typo never
keeps addresses longer than intended. Each authentication worker deletes expired
rows once an hour, first after a random delay of one to sixty-one minutes, at most
5000 rows per statement; several replicas may prune at once.

Recording never delays or fails a login. The insert runs after the login
continues, outside any transaction, with at most two in flight per process and a
two-second timeout. When both are in flight, or the SQL pool has no idle
connection, the row is dropped. Each history statement carries its own MariaDB
deadline (`SET STATEMENT max_statement_time=… FOR …`, which leaves nothing set
on the pooled connection): 2 s for the insert, 5 s for the prune's id lookup and
15 s for each delete. These abort lock and metadata-lock waits. A prune statement
stopped at its deadline ends that run, logged at most once a day; the next hour
retries. This is MariaDB syntax; the statements do not run on MySQL. Dropped and failed rows are counted and summarized
in at most one log line a minute, without account or address. History is
therefore best effort under load.

### Support cases

`20261214000002-support-cases.js` adds `support_cases` and its timeline,
`support_case_events` (SkyMist-Next/bgs#29), and the capability `case-schema: 1`.
It creates no rows. BGS writes what players do (the realm RPC's support
operations, see "Support operations" under "Worldserver service API"; the
Battle.net client's reports, see "Battle.net client reports" there) and the
system jobs (see "Case expiry and retention" below), `admin` what staff do.

`support_cases` holds one row per case:

- `category`: `help`, `report`, `bug`, `suggestion`, `appeal` or `other`.
- `state`: `open` (waiting for staff), `answered` (waiting for the player) or
  `closed`. A closed case has `closed_at` and an `outcome` (`resolved`,
  `no-action`, `duplicate` or `withdrawn`); a case that is not closed has
  neither.
- `account_id`: the account the case is about, which is the requester for `help`
  and the reported player for `report`.
- `channel`: `game` when a player submitted it through a realm or the Battle.net
  client, `staff` when a staff member opened it on a player's behalf, with
  `contact` as the contact reference.
- `escalation`: the lowest role level that may take the case (1 Support, 2 GM,
  3 Senior GM). `assigned_to` is a `staff_members.id` or NULL.
- `content_deleted_at`: when retention removed the timeline's content.

`open_slot` is a stored generated column under a unique key. It is
`help:<account_id>` or `report:<account_id>` while a help or report case is not
closed, and NULL otherwise, so the database refuses a second help case or a
second report case that is not closed for one account, whichever service writes
it. Other categories are not limited. The refusal is `ER_DUP_ENTRY` (1062) on
key `support_cases_open_slot`, for an INSERT, a reopen or a category change. A
transaction that tries to take a slot another transaction has just taken waits
for it, up to `innodb_lock_wait_timeout`: it gets 1062 when the other commits
and takes the slot when the other rolls back. Only the statement fails, but a
plain read in the same transaction may still miss the other case, because its
snapshot is older; find it with a locking read (`FOR UPDATE`). A writer also
has to expect `ER_LOCK_DEADLOCK` (1213), which rolls back the whole
transaction: InnoDB returns it to one of the waiters when three transactions
race for one slot and the first rolls back, and on Galera a slot taken at the
same time on another node is expected to surface as 1213 at commit rather than
as 1062.

`support_case_events` is the timeline, one row per event:

- `kind`: `submission` (what a player sent), `reply` (staff to the player),
  `note` (staff only), `change` (opened, taken, assigned, released, escalated,
  closed, reopened, withdrawn, resolved, expired; named in `details.change`) or
  `survey`.
- `author`: `player`, `staff` or `system`. `account_id` is the player who sent
  it, which for a report is the reporter, not the case's account.
  `staff_member_id` is the staff member.
- `attachment`: the submitted chat log as JSON. `delivered_at`: when a realm
  reported that it showed a reply to the player.

Every writer, BGS and `admin`, follows these rules:

- Lock the case row `FOR UPDATE` before changing the case or appending an
  event. Account rows are locked before case rows (ADR 0003).
- Every change sets `updated_at` and appends an event in the same transaction.
- A player's submission to an `answered` case sets it to `open`; a staff reply
  sets `open` to `answered`.
- Retention sets `body` and `attachment` to NULL and stamps
  `content_deleted_at`. The case row and `details` stay.

### Case expiry and retention

Two jobs change cases on their own (SkyMist-Next/bgs#32). Each authentication
worker runs them once an hour, first after a random delay of one to sixty-one
minutes, expiry first; several replicas may run them at once.

- **Expiry.** A case that has been `answered` for `SUPPORT_ANSWERED_DAYS`
  (default 7) is closed with outcome `resolved`. The period runs from the
  case's `updated_at`, its last change. A player's submission makes the case
  `open`, so an `answered` case has had nothing from the player since; any
  staff change (a reply, a note, an escalation, an assignment) sets
  `updated_at` and so starts the period again. The case gets `state` `closed`,
  `outcome` `resolved`, `closed_at` and `updated_at`, which frees the account's
  open slot. One event is appended: `kind` `change`, `author` `system`, no
  account, staff member or request ID, and `details`
  `{"change": "expired", "outcome": "resolved", "days": <the setting>, "since":
  <the updated_at it was measured from, ISO 8601 UTC>}`.
- **Retention.** `SUPPORT_RETENTION_DAYS` (default 365) after a case closed, its
  content is deleted: `body` and `attachment` of every event become NULL,
  `contact` becomes NULL and `summary` becomes `''` (it is cut from the
  player's own text, and the column is NOT NULL). `content_deleted_at` is
  stamped. The rest of the case row (who, category, outcome, times, character,
  assignment) and every event's `details`, kind, author and times stay.
  `updated_at` does not move and no event is appended: `updated_at` orders the
  staff queue, and deleting old content is not activity on the case. A case
  already stamped is not selected again, and `admin` refuses to reopen it.
- **Sanctions keep content.** A case named by a sanction (`sanctions.case_id`)
  keeps its content while any sanction naming it has not ended, and until
  `SUPPORT_RETENTION_DAYS` after the last of them ended (pinned on
  SkyMist-Next/bgs#32). A sanction ends:
  - when it was lifted (`lifted_at`);
  - when it was replaced (`replaced_by` set): at the `issued_at` of the
    sanction that replaced it, or at its own `issued_at` if that row is
    missing. A replacement that names the same case keeps the content by its
    own end;
  - a `warning`, when it was issued: a warning is never in force;
  - otherwise at `expires_at`. A sanction with none of these never ends: a
    permanent ban, never lifted or replaced, keeps the content for good.

  Where several apply, such as a sanction lifted and replaced, the earliest
  counts. Whichever is later, the case's close or the last sanction's end,
  starts the period.
- **A reopened case** is not `closed`, so retention leaves it alone; closing it
  again starts the period again.

Both settings take a whole number of days up to 36500; unset or empty means
the default and `0` turns that job off. Any other value also turns that job
off and logs one error at startup, as `LOGIN_HISTORY_DAYS` does: a typo never
deletes content early, since deletion cannot be undone.

How they run (ADR 0003):

- Each job selects up to 500 case IDs with a plain read, outside any
  transaction: expiry on the `support_cases_queue` index (`state`, then
  `updated_at` checked in the index), retention on `support_cases_closed` with
  `sanctions_case` for the sanction rule. Then each case is changed in a
  transaction of its own, by primary key, on that transaction's connection
  only, and checked again under its lock.
- **Expiry locks the account row, then the case row**, the order of a realm
  submission and of `admin`'s reopen. It needs the case to be still `answered`
  and still older than the period; a submission that reopened the case, or any
  staff change since the selection, wins and the case is skipped. A submission
  that comes while expiry holds the case waits on the account row and then
  finds the case closed, so it opens a new case in the freed slot. `admin`'s
  other changes lock only the case row and never an account row after it, so
  there is no cycle.
- **Retention locks the case row only** (it does not touch the open slot),
  then reads the sanctions naming the case, with the sanctions that replaced
  them, under a shared lock, which waits for a sanction written, lifted or
  replaced but not committed. It needs the case to be still closed,
  past the period, not yet stamped and kept by no sanction. A reopen in
  between wins; a reopen that comes while retention holds the case finds
  `content_deleted_at` set and is refused. Events are cleared by primary key,
  1000 per statement, in the case's transaction.
- A job stops when the SQL pool has waiters or no idle connection, when the
  worker stops, after a short batch, and after a full batch of which no case
  changed (other writers won them); it pauses 250 ms between batches. Each
  statement carries a MariaDB deadline (`SET STATEMENT max_statement_time`):
  5 s for the selections and the locks, 15 s for the writes. A deadlock or a
  statement stopped at its deadline rolls back that case and ends the run; the
  next hour retries. A deadline is logged at most once a day.
- The jobs log counts only (`Support cases expired`, `Support case content
  deleted`) and failures with the error class and code, never case content.

The retention selection reads every closed case older than the period in
`support_cases_closed` order, the stamped ones included, until it has 500 to
change. On a single MariaDB 11.4 node that took about 11 ms for 10,000 such
cases, 110 ms for 100,000 and 550 ms for 400,000. The sanction rule is
evaluated once per selection over the sanctions that name a case, each joined
to the sanction that replaced it by primary key: about 1 µs per such sanction
(8 ms more for 10,000, 90 ms more for 100,000, next to 100,000 old cases).

## Operator realm directory

Realm discovery, listing, and joining read `BGS_REALM_DATABASE.realmlist`
(default `skymist_operator`) through the existing MySQL connection. The chart
grants the runtime user SELECT on that table only. Deploy the operator schema
before the game-utilities worker; its readiness includes directory access.
Redis continues to hold tickets and authenticated connection state, while realm
metadata comes exclusively from SQL. Lists match the exact client version/build
and game-account region. Offline or expired realms remain visible but reject
joins. Core images must implement the operator's heartbeat/runtime contract.

## Worldserver service API

`node realm.js` consumes JSON RPC from `skymist.realm.rpc.v1.requests` in vhost
`skymist-realms`. The operator provisions Realm users that may publish requests
and consume only their own reply queues. Requests bind namespace, Realm UID,
Pod UID, process UUID, GameAccount ID, session UUID and generation. Account IDs
and generations are decimal strings through signed BIGINT; they never pass
through JavaScript numbers.

Redis holds Realm-scoped join tickets, session leases and one-use continuations.
A lease also binds the parent account and canonical socket address; it lasts
90 seconds and the native session renews it every five seconds. Ticket issuance
does not authorize world entry indefinitely: `session.open` checks current SQL
policy, and admission binds the returned generation before making a fresh
`account.policy` call. That call requires `arguments: {"address":"<canonical IP>"}`
so instance handoffs check their actual peer as well as the original lease peer.
IP-ban reads share the account authorization transaction and cannot acquire an
additional pool connection while holding the session SQL fence.

Account policy replies include effective security and explicit global/Realm
permission grants and denials. Static role definitions belong to the core's
world schema; denials win after role expansion. Global account administration
uses the BGS admin CLI. Shared gameplay reads/writes, summaries and durable
reservation recovery use JSON AMQP RPC; Redis is not their durable authority.

Small saves use `state.prepare` with up to 16 changes. Larger saves use
`state.begin` with `change_count` and `chunk_count`, followed by `state.append`
with the reservation ID, zero-based chunk index and at most 16 changes per
message. The reservation accepts at most 4,096 changes, 512 chunks and 8 MiB of
encoded chunk data. Each RPC retains its original request ID when recovering an
uncertain reply; conflicting replacement data for an existing chunk is rejected.
`state.seal` verifies all chunks, unique keys and current revisions before making
the reservation eligible for `state.commit`. Uploading or sealing applies no
shared changes. The core must commit its character SQL and outbox together before
committing the reservation, or prove rollback under its acknowledged SQL ownership
fence before aborting it. A staged finalization returns `change_count` instead of
an unbounded revision list. `state.pending` includes interrupted `staging` uploads
as well as `prepared` saves; `state.abort` remains available after lease loss.
The schema is installed by `20261103000003-staged-realm-reservations.js`.

The opt-in `scripts/realm-integration.js` fixture accepts `REALM_NATIVE_IMAGE`
to run the C++ admission/save client against real Redis/Sentinel, restricted RabbitMQ
users and the BGS receiver. Set `REALM_TEST_BUILD=26972` for the matching port's
OS-bound admission proof; the default remains 22900 for the preserved baseline.
It requires the existing disposable fixture ports
and Docker access, creates uniquely labelled temporary containers and private
configuration files, and cleans only those resources. It covers multi-chunk
commit/rollback and recovery after discarding a successful chunk acknowledgement.
The native recovery worker also exercises pending-save finalization after process
or lease loss, validates marker identity and retries a lost finalization reply.
Its caller must first authorize the process, acquire an acknowledged SQL ownership
epoch and keep admission/saves disabled until recovery completes. Runtime startup
wiring now gates native world initialization and admission. Character, inventory,
trade, creation, deletion, restoration and logout saves use acknowledged SQL and
outbox recovery in the core; actual-client gameplay acceptance remains pending.
Full native-client and
worldserver acceptance remain separate.

Startup permission uses `process.claim` / `process.check` with GameAccount and
generation `"0"`, exact build/expansion, the operator-selected revision and the
new SQL epoch. A claim also binds `previous_epoch`, read before requesting BGS
authorization. Directory migration v4 selects a single owned, current,
non-deleting Pod independently of online heartbeats. BGS migration
`20261103000004-realm-process-permits.js` stores immutable per-instance permits
and the active instance; a retired instance cannot reclaim its old permission.
The core conditionally replaces only its original SQL observation, requires an
acknowledged acquisition, completes reservation recovery, then confirms permission
and SQL ownership before admission. Periodic checks revoke native readiness on
ownership loss. Existing legacy LoginDatabase users, heartbeat/HTTP readiness and
gameplay save integration still prevent full operator-runtime acceptance.

### Support operations

Six realm RPC operations forward what a player submits and show the player
their case (SkyMist-Next/bgs#30). The realm stores nothing. Each needs an open
session (`game_account_id` is not `0`) and runs in the journaled transaction,
so a repeated request ID returns the first answer and writes nothing, and a
changed payload under the same ID is `IDEMPOTENCY_CONFLICT`. The account is the
calling game account's Battle.net account, resolved as for every operation.
IDs are decimal strings, times ISO-8601 UTC strings.

| Operation | Arguments | Result |
| --- | --- | --- |
| `support.submit` | `kind`, `character`, `text`, `location`, `report`, `chat_log` | `{case_id}`: the help case's ID, `null` for every other kind |
| `support.status` | `{}` | `{case, oldest_open_at}` |
| `support.withdraw` | `{}` | `{case_id}` |
| `support.resolve` | `{}` | `{case_id}` |
| `support.survey` | `{answers: {main, items: [{id, rank, comment}], comment}}` | `{recorded}` |
| `support.delivered` | `{event_id}` | `{}` |

**Arguments.** `kind` is `help`, `bug`, `suggestion` or `report`; `character`
is `{id, name}` (an unsigned 64-bit ID, a name of 1 to 48 characters); `text`
is at most 8000 bytes of UTF-8, empty only for a report; `location` is `null`
or `{map, x, y, z}` (`map` a 32-bit unsigned integer, the coordinates finite
numbers); `report` is `null` unless `kind` is `report`, and then `{reason,
target: {character_id, character_name, game_account_id}}` with `reason` one of
`spam`, `harassment`, `real_life_threat`, `inappropriate_name`,
`inappropriate_battle_tag`, `hacking`, `botting`, `other`; `chat_log` is at most
100 entries of `{at, text}` (`at` 32-bit unsigned seconds or `null`, `text` at
most 512 bytes). A survey has at most 15 items (`id` 32-bit unsigned, `rank` 0
to 255) and comments of at most 1000 bytes; `main` is 32-bit unsigned. Strings
must be well-formed Unicode (no lone surrogate). The submission `text`, each
chat log `text` and each survey comment hold no C0 control character other than
tab, line feed and carriage return, and no DEL, as `admin` requires of staff
text; a realm strips them before it submits. Only the envelope stays a
protocol error, dropped without a reply; arguments of any other shape or size
are answered `INVALID_SUBMISSION`, before any SQL, so the realm can tell the
player. A message is still limited to 256 KiB as a whole. A maximal valid
submission stays well under it: about 120 KB encoded, since the characters a
text may hold escape to at most two JSON bytes per byte (`"`, `\`, tab and line
breaks); with control characters (six bytes each) it would not.

**Refusals**, each `rejected` and not retryable unless stated, none journaled
(a retry runs again):

- `INVALID_SUBMISSION`: the arguments, or a report about the submitter's own
  Battle.net account (any of its game accounts).
- `TARGET_UNKNOWN`: a report naming a game account that does not exist.
- `SUPPORT_LIMIT`: per submitting Battle.net account, `help` 10 in a rolling
  hour; `bug` and `suggestion` together 10 in a rolling 24 hours; `report` 20
  in a rolling 24 hours, counting the Battle.net client's reports
  (`social_reports`) with the realms'. A submission that joins a case counts.
  A submission exactly one window old still counts.
- `NO_OPEN_CASE`: `support.withdraw` or `support.resolve` without a help case
  that is not closed. `NO_REPLY`: `support.resolve` on an `open` case.
- `SUPPORT_BUSY`, retryable: InnoDB chose the transaction as a deadlock victim
  (1213, also how Galera reports a failed certification), or another writer took
  the open slot without locking the account row (1062). Nothing was written;
  retrying under the same request ID runs again and finds the case.

**What each writes.** Every event has `author` `player`, `account_id` the
submitting account (for a report the reporter, not the case's account) and the
RPC's `request_id`. Every change sets the case's `updated_at`.

| Operation | Case row | Events |
| --- | --- | --- |
| `support.submit` `help` | joins the account's help case that is not closed (`answered` becomes `open`), or opens one | when opening, `change` `opened`; then `submission` |
| `support.submit` `report` | joins the reported account's report case that is not closed, or opens one about it | the same |
| `support.submit` `bug`, `suggestion` | always opens a case of that category | the same |
| `support.withdraw` | the help case that is not closed: `closed`, outcome `withdrawn` | `change` `withdrawn` |
| `support.resolve` | the `answered` help case: `closed`, outcome `resolved` | `change` `resolved` |
| `support.survey` | the most recently closed help case, if it closed within the last 24 hours (inclusive), has no survey since that close and its content was not deleted by retention (`content_deleted_at` NULL); else nothing and `recorded: false` | `survey` |
| `support.delivered` | nothing | stamps `delivered_at` on the reply, if it is a `reply` of a case of the caller's account and not stamped yet |

A new case has `channel` `game`, `escalation` 1, no assignee, `realm_uid` the
calling realm and `summary` the first line of the opening text, cut to 160
characters; a report without text gets `<reason>: <target character name>`,
cut the same way. A help, bug or suggestion case has the caller's game account and
submitting character; a report case has the reported game account and
character. A `submission` stores the text in `body` and a non-empty chat log in
`attachment` (the JSON array as sent). A `support.delivered` for another
account's event, a note or an unknown ID answers `{}` as well and changes
nothing. No text is added to a case after retention deleted its content:
`support.survey` answers `recorded: false` for a case whose
`content_deleted_at` is set.

`details` of each event:

- `submission`: `{kind, source: "realm", realm_uid, character, location,
  report}`, the arguments as sent.
- `change` `opened`: `{change: "opened", kind, source: "realm", realm_uid}`.
- `change` `withdrawn`: `{change: "withdrawn", previous_state, source:
  "realm", realm_uid}`, `previous_state` being `open` or `answered`.
- `change` `resolved`: `{change: "resolved", source: "realm", realm_uid}`.
- `survey`: `{main, items: [{id, rank}], source: "realm", realm_uid}`. The
  player's comments are content: the overall comment is the event's `body` and
  the item comments the `attachment` (`[{id, comment}]`, items with a comment
  only), so retention removes them and keeps the ranks.

**Status.** `case` is the account's help case that is not closed, or `null`:
`{case_id, state, text, opened_at, updated_at, assigned, escalation, reply}`.
`text` is the player's latest submission in the case (by event ID); `assigned`
whether a staff member holds it; `reply` the latest staff `reply` when the case
is `answered` (`{event_id, text, created_at, delivered}`), else `null`. Notes
are never shown, nor another account's case, nor a report case (the reported
player has none to see). `oldest_open_at` is the oldest `updated_at` among
`open` help cases of all accounts (the queue's order), or `null`. The case,
its latest submission and its latest reply are read in one statement, so from
one snapshot: a submission from another game account of the account, committed
meanwhile, is either wholly in the answer (`open`, no reply, its text) or not at
all (`answered`, the reply, the earlier text). Their texts are then read by
event ID.

**Text.** A submission's text, chat log, character names and survey comments
are personal data. They are stored only in the case tables and sent to MariaDB
as bound parameters, so the SQL trace (`BGS_SQL_LOG_FILE`) shows the statements
without them; no BGS log line carries them (Sequelize's own debug output,
enabled only with `DEBUG=sequelize:*`, prints parameters). The journal (`realm_rpc_outcomes`)
keeps the request fingerprint and the result, which carries no text: the
submitting operations answer IDs and flags only, and `support.status` journals
the IDs of the events it shows (`text_event_id`, `reply.event_id`) and reads
their text from the timeline on each answer, the first and every repeat. After
retention removed a text, it reads as empty.

**Locks and isolation.** These transactions run at `READ COMMITTED`, so the
counts and lookups made after the account lock see everything committed before
it (a `REPEATABLE READ` snapshot taken earlier in the transaction could miss a
submission and let a limit be passed). After the journal and session rows, as
every transactional operation, a submission locks the Battle.net account rows
it involves (the submitter's, which serializes its limit, and for a report the
reported account's, which serializes its open slot), one at a time in ascending
ID order, then the case row (ADR 0003, bgs#29). `support.withdraw` and
`support.resolve` free the slot and lock the account row first too.
`support.survey` and `support.delivered` take no slot and lock only the case
row. `support.status` is a read and locks no support row. `admin` locks the
account row and then the case row for a reopen, and only the case row for
other changes, so neither side waits on the other in the opposite order.
Other operations' transactions are unchanged.

### Battle.net client reports

A typed report from the Battle.net client (`ReportService.SubmitReport`: spam,
harassment, real-life threat, inappropriate BattleTag, hacking, botting) is
stored in `social_reports` as before and, in the same transaction, becomes a
submission to the reported account's report case (SkyMist-Next/bgs#31). It
joins that account's report case that is not closed (`answered` becomes
`open`) or opens one, with the code `support.submit` uses (`file()` in
`realm/support.js`), so both write the same shapes. Rows written to
`social_reports` before this change are not imported.

- **Target.** The client names a game account by its 32-bit handle. The case is
  about that game account's Battle.net account (`account_id`); a new case has
  `game_account_id` that game account, `realm_uid` `''`, no character
  (`character_id` and `character_name` NULL), `channel` `game` and
  `escalation` 1. A report about the reporter's own account is refused as
  before (0x7).
- **Events.** A case the report opens gets a `change` `opened` with `details`
  `{change: "opened", kind: "report", source: "bnet"}`, then the `submission`.
  Both have `author` `player`, `account_id` the reporter and `request_id` the
  report's operation ID (the retry key `social_mutations` journals). The
  submission's `body` is the note (`''` without one); its `attachment` is the
  reported text that a harassment or real-life threat report quotes, as a
  one-line chat log `[{"at": null, "text": ...}]`, or NULL; its `details` are
  `{kind: "report", source: "bnet", report: {reason, target: {game_account_id,
  battle_tag}, spam_source}}`. `reason` is `spam`, `harassment`,
  `real_life_threat`, `inappropriate_battle_tag`, `hacking` or `botting`;
  `battle_tag` is the reported account's BattleTag as stored when the report
  was made; `spam_source`, for spam reports only, is `other`, `friend_invite`,
  `whisper` or `chat`. The BattleTag an inappropriate-BattleTag report quotes
  stays in `social_reports.details` only.
- **Summary** of a new case: the first line of the note, cut to 160
  characters; without a note `<reason>: <reported BattleTag>`, cut the same way.
- **Text.** The note, the quoted text and the quoted BattleTag hold no C0
  control character other than tab, line feed and carriage return, and no DEL.
  Such a report is refused with 0xafcb before any SQL, as a NUL already was.
  The sizes are unchanged (4096 bytes each and serialized).
- **Limit.** 20 reports in a rolling 24 hours per reporting Battle.net account,
  one count for both paths: `social_reports` rows plus report submissions with
  `source` `realm`. A client report counts once, by its `social_reports` row.
  The client is refused with 0xafd0, a realm with `SUPPORT_LIMIT`.
- **Repeats.** A repeated operation ID returns the first answer and writes
  nothing (one `social_reports` row, one submission); a changed report under it
  is refused (0x7).
- **Answer.** Unchanged and empty. The graph's journaled result names the
  `social_reports` row only, never the case nor whether the report opened it.
- **Locks.** As every graph mutation, at `READ COMMITTED`: the reporter's and
  the reported account's rows, one at a time in ascending ID order, then the
  case row (ADR 0003, bgs#29). The reported account's row serializes its open
  slot against realm reports and `admin`'s reopen.
- **Failures.** Any failure, the case write's included, rolls the whole report
  back: the `social_reports` row, the case, its events, the receipt and the
  outbox event. The client is answered as for any failed report: a social
  refusal by its status, anything else (a SQL error, a deadlock 1213, a failed
  Galera certification) with 0x1 (`ERROR_INTERNAL`). Nothing is journaled, so
  the same operation ID runs again. The log line of such a failure carries the
  error class and code only (`Report not stored`, for example
  `SequelizeDatabaseError`, `ER_LOCK_DEADLOCK`, 1213): Sequelize keeps the failed
  statement's bound parameters on the error, and they can hold the note.

## Cataclysm 15595

Build 15595 uses expansion-3 licenses, persisted native aliases and the explicit
`Command_RealmJoinRequest_v0_b9` adapter. Apply the WoW-license identity migration
before updating writers. [The Cataclysm contract](docs/cataclysm-15595.md) describes
allocation/backfill, immutable identity, the raw 40-byte key, 60-second Redis
supersession/claim semantics and the separate service/native validation gates.

## Guild authentication and relocation

The BGS-owned authenticator and guild publication contracts are described in
[the core integration guide](../cataclysm-core/docs/guild-bgs-integration.md).
Run both new BGS migrations before enabling operator guild transfers. REST and
private admin share the enrollment encryption key; realm workers receive only
non-secret enrollment metadata.

# Changelog

## [0.15.1](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.15.0...app-tracking-v0.15.1) (2026-12-27)


### Bug Fixes

* link to the privacy notice on the app-tracking website ([f4eaf02](https://github.com/sebastian-software/app-tracking/commit/f4eaf022bc6c9843f68cfaa4b991b5187d31b610))

## [0.15.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.14.0...app-tracking-v0.15.0) (2026-12-25)


### Features

* register Ferrolex versions and opt-in usage ([#308](https://github.com/sebastian-software/app-tracking/issues/308)) ([f1472ea](https://github.com/sebastian-software/app-tracking/commit/f1472ea07832e30c611473ac12dd390f9994bcb3))

## [0.14.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.13.1...app-tracking-v0.14.0) (2026-12-19)


### Features

* **clients:** offer per-tool online service choices ([#306](https://github.com/sebastian-software/app-tracking/issues/306)) ([5ca25a4](https://github.com/sebastian-software/app-tracking/commit/5ca25a492b17300cc47315224198c6b81519531f))
* **clients:** support bounded retries and host trust for direct downloads ([#305](https://github.com/sebastian-software/app-tracking/issues/305)) ([6be0d37](https://github.com/sebastian-software/app-tracking/commit/6be0d37ce92ac5a7e86f869e0854a32a2b53df34))

## [0.13.1](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.13.0...app-tracking-v0.13.1) (2026-12-19)


### Bug Fixes

* **service:** keep cold version lookups alive instead of answering 503 ([#301](https://github.com/sebastian-software/app-tracking/issues/301)) ([0e7beb7](https://github.com/sebastian-software/app-tracking/commit/0e7beb754d0496962206baabda43485e224d8c96))
* **storage:** raise daily pre-registration tombstone cap to 100,000 ([#304](https://github.com/sebastian-software/app-tracking/issues/304)) ([06685c7](https://github.com/sebastian-software/app-tracking/commit/06685c7ba2dbb447a058f6aa033efe13e653dcf5))

## [0.13.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.12.1...app-tracking-v0.13.0) (2026-12-18)


### Features

* **cli:** expose --dry-run without clap; add integrator quick start and parity gaps ([#286](https://github.com/sebastian-software/app-tracking/issues/286)) ([aa06b98](https://github.com/sebastian-software/app-tracking/commit/aa06b98c3fc6fa7529478e27af8634856bfe49db))


### Bug Fixes

* **clients:** apply private-file checks to the update cache ([#287](https://github.com/sebastian-software/app-tracking/issues/287)) ([bba3ed4](https://github.com/sebastian-software/app-tracking/commit/bba3ed4a857ba9f27e1af45f56e0caf792074aaa))
* **clients:** explain telemetry blocks and update-check statistics in the telemetry command ([#289](https://github.com/sebastian-software/app-tracking/issues/289)) ([0ebdd37](https://github.com/sebastian-software/app-tracking/commit/0ebdd3773b5908a90ffccfe9c62cc5d189cbc02b))
* **deps:** update actions/upload-pages-artifact action to v5.0.1 ([#294](https://github.com/sebastian-software/app-tracking/issues/294)) ([cf04aef](https://github.com/sebastian-software/app-tracking/commit/cf04aef3a77c26b598f6acd6bdcb5609e2fb415b))
* **deps:** update dependency @workos-inc/node to v12.6.0 ([db38959](https://github.com/sebastian-software/app-tracking/commit/db38959073e7408bba6a41131f07f5fe58034f85))
* **deps:** update dependency oxfmt to v0.83.0 ([#296](https://github.com/sebastian-software/app-tracking/issues/296)) ([9b1239a](https://github.com/sebastian-software/app-tracking/commit/9b1239a5a731a93f61b0c316564ea0338039a3ac))
* **deps:** update googleapis/release-please-action action to v5.0.3 ([07a7c30](https://github.com/sebastian-software/app-tracking/commit/07a7c304e9bf8046b8326053bbeb3b5521a8569a))
* **deps:** update postgres:19.0-alpine docker digest to 6b82e2d ([#293](https://github.com/sebastian-software/app-tracking/issues/293)) ([b858a95](https://github.com/sebastian-software/app-tracking/commit/b858a95e536f11d7f01396a7c8c7847e3c55c174))
* **deps:** update taiki-e/install-action action to v2.91.3 ([#295](https://github.com/sebastian-software/app-tracking/issues/295)) ([4c92c9c](https://github.com/sebastian-software/app-tracking/commit/4c92c9c8c54fb1078f87a7b7e45b69cebd99fe9f))
* **node-client:** align reset, update-check, settings, and veto behavior with Rust ([#290](https://github.com/sebastian-software/app-tracking/issues/290)) ([3dd887b](https://github.com/sebastian-software/app-tracking/commit/3dd887bddac4e73e2a37748a08a64febbb5e0f21))
* **reporting:** harden dashboard month range and error states ([#284](https://github.com/sebastian-software/app-tracking/issues/284)) ([42d2fa0](https://github.com/sebastian-software/app-tracking/commit/42d2fa0be064cce42b7d65dc42b6149593946722))
* **reporting:** restore no-store on public usage; correct retention, limits, and activation docs ([#283](https://github.com/sebastian-software/app-tracking/issues/283)) ([cfafd4d](https://github.com/sebastian-software/app-tracking/commit/cfafd4d7a6e915dfd09852ceb22bf420e845c777))
* **service:** alert on stale version responses and extend background refreshes ([#292](https://github.com/sebastian-software/app-tracking/issues/292)) ([db49135](https://github.com/sebastian-software/app-tracking/commit/db49135378c64adab8d0f2e5b1b401929a6513e5))
* **service:** persist the version fallback, slim the edge bundle, and harden statistics ([#282](https://github.com/sebastian-software/app-tracking/issues/282)) ([ebd30ed](https://github.com/sebastian-software/app-tracking/commit/ebd30edb87cd761a83349075b6ff5050bf56ec28))
* **storage:** harden migrations, retention budgets, and history finalization ([#285](https://github.com/sebastian-software/app-tracking/issues/285)) ([bb62ecf](https://github.com/sebastian-software/app-tracking/commit/bb62ecf3972d1a247d28a226d220da24da2f82c3))
* **storage:** require the maintenance login for retention and operations ([#297](https://github.com/sebastian-software/app-tracking/issues/297)) ([ffd1c95](https://github.com/sebastian-software/app-tracking/commit/ffd1c95a2a1b36ddcfb402ee7dfb9d90ade0f7b7))

## [0.12.1](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.12.0...app-tracking-v0.12.1) (2026-12-15)


### Bug Fixes

* **project:** isolate git config subprocess from ambient HOME and global config ([#249](https://github.com/sebastian-software/app-tracking/issues/249)) ([b520724](https://github.com/sebastian-software/app-tracking/commit/b520724669919eed1bc8ede9dacff57659e9db97))

## [0.12.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.11.2...app-tracking-v0.12.0) (2026-12-15)


### Features

* **storage:** harden ingestion, service stats, maintenance, migrations, and DB roles ([#229](https://github.com/sebastian-software/app-tracking/issues/229)) ([926144c](https://github.com/sebastian-software/app-tracking/commit/926144c2d9c288ec3b373fa21a46619ac659d135))


### Bug Fixes

* **clients:** add queue epoch, drop quota-rejected batches, and clamp future deadlines in CLI ([#247](https://github.com/sebastian-software/app-tracking/issues/247)) ([d7cc780](https://github.com/sebastian-software/app-tracking/commit/d7cc7806946bd5e898b83de2cb0995769ab90515))
* **clients:** align deletion retries, withdrawal confirmation, batch cap, and clock rollback ([#222](https://github.com/sebastian-software/app-tracking/issues/222)) ([ab9632d](https://github.com/sebastian-software/app-tracking/commit/ab9632d1e1221a05c4f7efc50f302bf0a1c2d1be))
* **clients:** enforce read-only dry-run, close parity gaps, harden Rust paths, and fix Node packaging ([#230](https://github.com/sebastian-software/app-tracking/issues/230)) ([d4b6b8b](https://github.com/sebastian-software/app-tracking/commit/d4b6b8b371dd640c4f9e1970f2bf5eaf96fb02bc))
* **clients:** release locks across network calls and recover corrupt state on privacy controls ([#223](https://github.com/sebastian-software/app-tracking/issues/223)) ([3173825](https://github.com/sebastian-software/app-tracking/commit/3173825f4eb305041f85a36474484e97564e9940))
* **clients:** unify consent prompts, enforce 200 ms update budget with cached machine ID, and update yanked serde ([#225](https://github.com/sebastian-software/app-tracking/issues/225)) ([6bf51ca](https://github.com/sebastian-software/app-tracking/commit/6bf51ca19b5892d1e389bb00f2b80f3ea9830496))
* **clients:** write reporting state only when it changed ([#216](https://github.com/sebastian-software/app-tracking/issues/216)) ([0ecbee1](https://github.com/sebastian-software/app-tracking/commit/0ecbee1bbe6b3d4d06fd6190c455f1451da9a50b))
* **deps:** update dependency @workos-inc/node to v12.5.0 ([#236](https://github.com/sebastian-software/app-tracking/issues/236)) ([40f11dc](https://github.com/sebastian-software/app-tracking/commit/40f11dced07733fc0de8f4da1fbac4c4a4c233c1))
* **deps:** update dependency jose to v6.3.1 ([#215](https://github.com/sebastian-software/app-tracking/issues/215)) ([47ff282](https://github.com/sebastian-software/app-tracking/commit/47ff28217f4dbdb4dc3f1957c17840bdb2987da4))
* **deps:** update dependency playwright to v1.66.0 ([#237](https://github.com/sebastian-software/app-tracking/issues/237)) ([2c68ec2](https://github.com/sebastian-software/app-tracking/commit/2c68ec21ed76a0d98d5b4eba7991fa0dd4d0fde3))
* **deps:** update googleapis/release-please-action action to v5.0.2 ([#235](https://github.com/sebastian-software/app-tracking/issues/235)) ([7411333](https://github.com/sebastian-software/app-tracking/commit/7411333756baa7efedc4427d87114d4f73d4acbf))
* **deps:** update pnpm to v12.29.0 ([#238](https://github.com/sebastian-software/app-tracking/issues/238)) ([e625179](https://github.com/sebastian-software/app-tracking/commit/e625179712ccffed14d43a39ec0c8f862357ab89))
* **deps:** update postgres:19.0-alpine docker digest to 5ff0267 ([#233](https://github.com/sebastian-software/app-tracking/issues/233)) ([348ad7a](https://github.com/sebastian-software/app-tracking/commit/348ad7a950df61e69ebf89374fcc1ee8623a8ac5))
* **node-client:** zero-dep lock lease, Windows rename retry, and worker/proxy hardening ([#224](https://github.com/sebastian-software/app-tracking/issues/224)) ([efe8912](https://github.com/sebastian-software/app-tracking/commit/efe891205612b8ed914b8b88c027bb2b6c3a8308))
* **service:** filter out-of-bounds update client versions before storage routing ([#246](https://github.com/sebastian-software/app-tracking/issues/246)) ([6fda42c](https://github.com/sebastian-software/app-tracking/commit/6fda42c3d1553674ebe708c50480ee253080d9c6))
* **service:** share parsed upstream snapshots, cache public usage, honor clock skew, and harden HTTP headers ([#227](https://github.com/sebastian-software/app-tracking/issues/227)) ([a092307](https://github.com/sebastian-software/app-tracking/commit/a092307ffb517ff3775797ae2e90afad435afca9))
* **storage:** tombstone deleted installations to prevent post-deletion registration ([#248](https://github.com/sebastian-software/app-tracking/issues/248)) ([7e0bb00](https://github.com/sebastian-software/app-tracking/commit/7e0bb0055c67e4fddbb2c982d22539f072bc5f4c))


### Performance Improvements

* **clients:** cut CLI counting overhead to &lt;1 ms with split queue storage and cached project hashes ([#221](https://github.com/sebastian-software/app-tracking/issues/221)) ([26df00b](https://github.com/sebastian-software/app-tracking/commit/26df00bbae75f3fb87b144eab5374bf0999b6eb1))

## [0.11.2](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.11.1...app-tracking-v0.11.2) (2026-12-10)


### Bug Fixes

* **clients:** keep personal consent controls on personal state in CI ([#212](https://github.com/sebastian-software/app-tracking/issues/212)) ([561e601](https://github.com/sebastian-software/app-tracking/commit/561e60199f14120b59351744e51b0dc5285eab5c))
* **clients:** print the same snake_case telemetry --json keys in Node and Rust ([#210](https://github.com/sebastian-software/app-tracking/issues/210)) ([d180391](https://github.com/sebastian-software/app-tracking/commit/d1803914774624390834822a063d2dc560a4c657))
* **retention:** run each maintenance subsystem independently ([#207](https://github.com/sebastian-software/app-tracking/issues/207)) ([ed6b7c3](https://github.com/sebastian-software/app-tracking/commit/ed6b7c3b6abba2c10d0ced1ba8e2857f50958e2c)), closes [#177](https://github.com/sebastian-software/app-tracking/issues/177)
* **service:** serve stale version snapshots without waiting for the upstream refresh ([#209](https://github.com/sebastian-software/app-tracking/issues/209)) ([78a43ba](https://github.com/sebastian-software/app-tracking/commit/78a43ba0bd3198d9eba098d3ceb992379cb27852)), closes [#179](https://github.com/sebastian-software/app-tracking/issues/179)
* stop identity removal from erasing finalized monthly history ([#155](https://github.com/sebastian-software/app-tracking/issues/155)) ([8e964fa](https://github.com/sebastian-software/app-tracking/commit/8e964fac12d06ee75a1c1f00b05592f4e79a2c38))
* **storage:** finish event deletions server-side and drop deleted quota rows ([#214](https://github.com/sebastian-software/app-tracking/issues/214)) ([960aa8e](https://github.com/sebastian-software/app-tracking/commit/960aa8e74ca674effebaad73cb58c08b0daf9db8))

## [0.11.1](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.11.0...app-tracking-v0.11.1) (2026-12-09)


### Bug Fixes

* **cli:** honor personal disabled veto for service statistics in CI ([#153](https://github.com/sebastian-software/app-tracking/issues/153)) ([aebaf7d](https://github.com/sebastian-software/app-tracking/commit/aebaf7dab4e79b02c5df78cef13be7feea955eac))

## [0.11.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.10.0...app-tracking-v0.11.0) (2026-12-09)


### Features

* generalize update statistics and shared CLI telemetry infrastructure ([#149](https://github.com/sebastian-software/app-tracking/issues/149)) ([f57d9fe](https://github.com/sebastian-software/app-tracking/commit/f57d9fe055afac859e9d384df1dbc0bb0b70da74))


### Bug Fixes

* **deps:** update dependency jose to v6.3.0 ([#146](https://github.com/sebastian-software/app-tracking/issues/146)) ([b9f4bd7](https://github.com/sebastian-software/app-tracking/commit/b9f4bd7a554fd87e2f53759586dd1336f545288d))
* **deps:** update dependency oxfmt to v0.82.0 ([#147](https://github.com/sebastian-software/app-tracking/issues/147)) ([c22299c](https://github.com/sebastian-software/app-tracking/commit/c22299c23634323b6deff62f709adba49605d565))

## [0.10.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.9.0...app-tracking-v0.10.0) (2026-12-08)


### Features

* **statistics:** count Palamedes repository-device pairs ([#145](https://github.com/sebastian-software/app-tracking/issues/145)) ([6e618af](https://github.com/sebastian-software/app-tracking/commit/6e618afb1c1189b21144ed1bf52620e44cbd515c))

## [0.9.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.8.0...app-tracking-v0.9.0) (2026-12-08)


### Features

* **reporting:** count Palamedes update requests and space out opt-in reminders ([#144](https://github.com/sebastian-software/app-tracking/issues/144)) ([003d8bf](https://github.com/sebastian-software/app-tracking/commit/003d8bf09101dab484016c62f644649b083be5eb))
* **reporting:** share library setup and session counters ([b89062d](https://github.com/sebastian-software/app-tracking/commit/b89062dbae9a5305066a31ee24f2b9fcd22efc73))


### Bug Fixes

* **deps:** update Rust SDK dependencies ([#142](https://github.com/sebastian-software/app-tracking/issues/142)) ([fabb71e](https://github.com/sebastian-software/app-tracking/commit/fabb71e6e4b9945ccdab1dd534ae5db13467ccb0))
* **deps:** update the Node toolchain and CI dependencies ([#143](https://github.com/sebastian-software/app-tracking/issues/143)) ([83867ab](https://github.com/sebastian-software/app-tracking/commit/83867ab5bca912b9c2278e7dd987125e894371e8))

## [0.8.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.7.1...app-tracking-v0.8.0) (2026-11-23)


### Features

* issue protected links for build assets ([#131](https://github.com/sebastian-software/app-tracking/issues/131)) ([5cff514](https://github.com/sebastian-software/app-tracking/commit/5cff514df1fa22fe94838203b28601cc78805810))
* share CLI reporting lifecycle across SDKs ([#121](https://github.com/sebastian-software/app-tracking/issues/121)) ([f2922f0](https://github.com/sebastian-software/app-tracking/commit/f2922f0d1b7aad7ef63179c53af854ab868df621))
* verify signed asset downloads in both SDKs ([#138](https://github.com/sebastian-software/app-tracking/issues/138)) ([ff3bc1e](https://github.com/sebastian-software/app-tracking/commit/ff3bc1e79d71347e245ccddcea82b3a6cc9705f8))


### Bug Fixes

* accept Bunny certificate success without JSON ([#136](https://github.com/sebastian-software/app-tracking/issues/136)) ([289b21c](https://github.com/sebastian-software/app-tracking/commit/289b21c80e135952fdd2694dc02e449a6811cbba))
* align download resource ID validation ([#122](https://github.com/sebastian-software/app-tracking/issues/122)) ([eec9e79](https://github.com/sebastian-software/app-tracking/commit/eec9e7912f3c69a44e043eb0f8bca1bf34585e3e))
* **ci:** identify obsolete validation by its immutable run SHA ([#135](https://github.com/sebastian-software/app-tracking/issues/135)) ([301f751](https://github.com/sebastian-software/app-tracking/commit/301f751538617130ad9296ad8be33b3ff60fe415))
* clarify reporting filter and chart states ([#123](https://github.com/sebastian-software/app-tracking/issues/123)) ([bb37a6c](https://github.com/sebastian-software/app-tracking/commit/bb37a6c9ee08355771d040042b2d90b12c3433c7))
* **deps:** apply Node LTS and PostgreSQL CI security updates ([#124](https://github.com/sebastian-software/app-tracking/issues/124)) ([fb1e233](https://github.com/sebastian-software/app-tracking/commit/fb1e23388f3f0c9688b11004cffcf1cd4db28fed))
* **deps:** update dependency axe-core to v4.14.0 ([#111](https://github.com/sebastian-software/app-tracking/issues/111)) ([01a9163](https://github.com/sebastian-software/app-tracking/commit/01a9163cea2d0b25120233132c006f57b9c2edc4))
* **deps:** update dependency jose to v6.2.15 ([#110](https://github.com/sebastian-software/app-tracking/issues/110)) ([f22ef7f](https://github.com/sebastian-software/app-tracking/commit/f22ef7fa9a163602ee59bfb5f6fdec4bed9490af))
* **deps:** update dependency oxfmt to v0.75.0 ([290b2ab](https://github.com/sebastian-software/app-tracking/commit/290b2ab6c11b449f6a1997745081586df6edc6f6))
* **deps:** update dependency oxfmt to v0.77.0 ([#114](https://github.com/sebastian-software/app-tracking/issues/114)) ([8ee9411](https://github.com/sebastian-software/app-tracking/commit/8ee9411ac8a2e0866c8a8d6b7474c20beb7baa30))
* **deps:** update dependency playwright to v1.65.1 ([#109](https://github.com/sebastian-software/app-tracking/issues/109)) ([16b1fbf](https://github.com/sebastian-software/app-tracking/commit/16b1fbf139849fdee5a7f4c5c350b04e43e23cb7))
* **deps:** update locked ureq to 3.5.2 ([#126](https://github.com/sebastian-software/app-tracking/issues/126)) ([57a886c](https://github.com/sebastian-software/app-tracking/commit/57a886c2c306c5ae88cdfcedff4dc97654916fc5))
* **deps:** update the Node toolchain and JavaScript dependencies ([#129](https://github.com/sebastian-software/app-tracking/issues/129)) ([a7bfa33](https://github.com/sebastian-software/app-tracking/commit/a7bfa3347f64b4891ec742e127421ce9640e25da))
* **deps:** update WorkOS and JOSE ([#125](https://github.com/sebastian-software/app-tracking/issues/125)) ([13783f7](https://github.com/sebastian-software/app-tracking/commit/13783f75c37a815a1e5c6f75d69b2dc23670e1d3))
* **deps:** use PostgreSQL 19 in storage CI ([#130](https://github.com/sebastian-software/app-tracking/issues/130)) ([b32efcb](https://github.com/sebastian-software/app-tracking/commit/b32efcb87f980290a07bfc6b5fa63bf838d4b7ea))

## [0.7.1](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.7.0...app-tracking-v0.7.1) (2026-11-03)


### Bug Fixes

* **deps:** update dependency @workos-inc/node to v12.1.0 ([35bc6cb](https://github.com/sebastian-software/app-tracking/commit/35bc6cbe0a2b2032f0548eeb24fc8d9b7b5273f4))
* **deps:** update pnpm/action-setup digest to 73e4699 ([a6e57e5](https://github.com/sebastian-software/app-tracking/commit/a6e57e512c14bc7243776d2a7f2344e22d16df6f))
* **deps:** update postgres:18.6-alpine docker digest to 10a5c69 ([8a95120](https://github.com/sebastian-software/app-tracking/commit/8a95120e75758fe0cf3c30ecdb0bea0172de3693))
* **rust:** retry transient worker state contention ([b43832f](https://github.com/sebastian-software/app-tracking/commit/b43832fbd598b4ab7c2c92eda3d5de38e7bc6402))

## [0.7.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.6.1...app-tracking-v0.7.0) (2026-10-30)


### Features

* add interoperable shared profile linking ([#91](https://github.com/sebastian-software/app-tracking/issues/91)) ([09e18f6](https://github.com/sebastian-software/app-tracking/commit/09e18f638a4556ac644a95a0abe85fe4fcbbdef4))
* add Node consent reminders ([#85](https://github.com/sebastian-software/app-tracking/issues/85)) ([cee840c](https://github.com/sebastian-software/app-tracking/commit/cee840c8dbf2d0c9be717712f3e5ea2edca5e748))
* add Node history and public usage permissions ([#87](https://github.com/sebastian-software/app-tracking/issues/87)) ([84edf7e](https://github.com/sebastian-software/app-tracking/commit/84edf7e6007707e0269a0eaee08f86c80b2ab1b8))
* **node:** add independent updates and CLI lifecycle ([#99](https://github.com/sebastian-software/app-tracking/issues/99)) ([c98ea59](https://github.com/sebastian-software/app-tracking/commit/c98ea59de7bd7524a5e1155c42fb77876f147ea5))
* **node:** support Node.js 22, 24, and 26 ([#96](https://github.com/sebastian-software/app-tracking/issues/96)) ([ea8b10f](https://github.com/sebastian-software/app-tracking/commit/ea8b10f9fe4e449b748800190187206b172074cd))
* register Ardo versions and opt-in usage ([#95](https://github.com/sebastian-software/app-tracking/issues/95)) ([959c0f4](https://github.com/sebastian-software/app-tracking/commit/959c0f4686ee53adfe0e11b9dfe70bb1649e137d))

## [0.6.1](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.6.0...app-tracking-v0.6.1) (2026-10-30)


### Bug Fixes

* **deps:** update actions/checkout action to v7 ([#75](https://github.com/sebastian-software/app-tracking/issues/75)) ([1e9039a](https://github.com/sebastian-software/app-tracking/commit/1e9039ac7c0b9d767819d998ffca383c9d5e6816))
* **deps:** update actions/configure-pages action to v6 ([#76](https://github.com/sebastian-software/app-tracking/issues/76)) ([253ebe9](https://github.com/sebastian-software/app-tracking/commit/253ebe9200359a834512010d5460ae6a986d2088))
* **deps:** update actions/deploy-pages action to v5 ([#77](https://github.com/sebastian-software/app-tracking/issues/77)) ([8e1a30c](https://github.com/sebastian-software/app-tracking/commit/8e1a30c5d20e6cea81cc52f45eef69659cd662de))
* **deps:** update actions/setup-node action to v7 ([#78](https://github.com/sebastian-software/app-tracking/issues/78)) ([2c1f116](https://github.com/sebastian-software/app-tracking/commit/2c1f1169103ab863e1ee57623d79544a760fa307))
* **deps:** update actions/upload-artifact action to v7 ([#79](https://github.com/sebastian-software/app-tracking/issues/79)) ([50c5907](https://github.com/sebastian-software/app-tracking/commit/50c59071020ce042cf52d150980ce0fe8550d5f1))
* **deps:** update actions/upload-pages-artifact action to v5 ([#80](https://github.com/sebastian-software/app-tracking/issues/80)) ([b9073a0](https://github.com/sebastian-software/app-tracking/commit/b9073a0eb73879b7f9a85fabeae04acd047fcac7))
* **deps:** update pnpm to v12 ([#81](https://github.com/sebastian-software/app-tracking/issues/81)) ([e990c34](https://github.com/sebastian-software/app-tracking/commit/e990c340f73ede03b84541396d4dfb8d024043c5))
* **deps:** update pnpm/action-setup action to v6 ([#82](https://github.com/sebastian-software/app-tracking/issues/82)) ([f70429f](https://github.com/sebastian-software/app-tracking/commit/f70429fe873285c5c2bbd03f16acff9f2d0ae05a))
* **deps:** update rust-lang/crates-io-auth-action to v1.0.6 ([#74](https://github.com/sebastian-software/app-tracking/issues/74)) ([9fe6a9f](https://github.com/sebastian-software/app-tracking/commit/9fe6a9f544ae929f2dab58eb291558eb201ba7af))

## [0.6.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.5.0...app-tracking-v0.6.0) (2026-10-29)


### Features

* add a pure TypeScript Node.js client ([90cf48d](https://github.com/sebastian-software/app-tracking/commit/90cf48de887d6ca1f455227cc91d43950fa7631f))
* add aggregate service statistics and consent reminders ([#69](https://github.com/sebastian-software/app-tracking/issues/69)) ([4eb69df](https://github.com/sebastian-software/app-tracking/commit/4eb69dfccd06b1b2151581f08b5d0ea020a6dcb2))


### Bug Fixes

* version and release Rust and Node clients together ([b403244](https://github.com/sebastian-software/app-tracking/commit/b40324467c40803633ebf4941b3e475b620f6464))

## [0.5.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.4.0...app-tracking-v0.5.0) (2026-10-28)


### Features

* add separately permitted 24-month usage history ([#62](https://github.com/sebastian-software/app-tracking/issues/62)) ([030815c](https://github.com/sebastian-software/app-tracking/commit/030815c763218bf77e662b631eadc3824c334636))
* add separately permitted cross-tool profile linking ([#64](https://github.com/sebastian-software/app-tracking/issues/64)) ([e2d1556](https://github.com/sebastian-software/app-tracking/commit/e2d1556006e8176983999e367304df07583cac3d))
* publish reusable additional consent notices ([#65](https://github.com/sebastian-software/app-tracking/issues/65)) ([fc28104](https://github.com/sebastian-software/app-tracking/commit/fc281040eebba5325fd954aac8e99797f7f6b0e8))
* require separate consent for public usage totals ([#66](https://github.com/sebastian-software/app-tracking/issues/66)) ([a9f3906](https://github.com/sebastian-software/app-tracking/commit/a9f390662010a1fc9413802f7cbae30ec723f479))

## [0.4.0](https://github.com/sebastian-software/app-tracking/compare/app-tracking-v0.3.0...app-tracking-v0.4.0) (2026-10-27)


### Features

* ship unified Rust tracking and verified downloads ([#56](https://github.com/sebastian-software/app-tracking/issues/56)) ([8f60d40](https://github.com/sebastian-software/app-tracking/commit/8f60d40e8264cf894f59a1ea56119f278b0a9dc9))

## [0.3.0](https://github.com/sebastian-software/app-tracking/releases/tag/app-tracking-v0.3.0) (2026-10-26)

### Features

- Add bounded background telemetry delivery through `run_in_background` and
  `run_background_worker`. The command persists counts and returns without
  waiting for network delivery or worker completion.
- Preserve consent, offline controls, immutable batches, retry backoff, and
  generation-safe acknowledgements. The worker has a five-second request
  deadline; synchronous APIs and independent update checks remain available.

### Bug Fixes

- Isolate standard streams and Windows handle inheritance so captured command
  output can close while the telemetry worker finishes.

### Validation

- Add real-process regression coverage on Linux, macOS, and Windows, including
  execution from a path containing spaces.

This entry and the GitHub release backfill the already published crate at
`app-tracking-v0.3.0`. Earlier versions were published manually; Release Please
maintains subsequent entries.

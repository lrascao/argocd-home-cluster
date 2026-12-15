# Node-RED

Git is the source of truth for every Node-RED flow and for the palette (the
installed node packages). Argo deploys them; the editor stays fully usable, and
`bin/nr pull` carries editor changes back into git. There is no export/import
step in either direction.

| Path | What it is |
|---|---|
| `flows/00-config.json` | global config nodes (MQTT brokers, Telegram bot, dashboard base, ...) |
| `flows/NN-<tab>.json` | one tab each: the `tab` node and every node on it, in tab order |
| `palette/package.json`, `palette/package-lock.json` | the palette, exactly as installed |
| `sealed-secret.yaml` | `nodered-env`: the values the flows read as environment variables |
| `gitops/seed.js` | the `gitops-seed` initContainer: puts git's flows and palette on the PVC before Node-RED starts |
| `bin/nr` | the laptop side: `pull`, `check`, `diff`, `status` (reads the cluster, never writes to it) |
| `kustomization.yaml` | turns the files above into ConfigMaps whose name changes with their content |
| `configmap.yaml` | `settings.js`; not generated, so a change to it alone restarts nothing (see "Context") |

Requirements for `bin/nr`: node and kubectl with a context on the cluster. Run
it from anywhere: `nodered/bin/nr <command>`.

## Changing a flow in the editor

1. Edit and Deploy, as always. The change is live at once.
2. `nodered/bin/nr pull`. It writes the changed `flows/*.json` (and the palette,
   and the file list in `kustomization.yaml`), and refuses, writing nothing, if
   a sealed value would land in plain text (see "Sealed values").
3. Review `git diff`, commit, push. Argo restarts Node-RED; `gitops-seed` finds
   the live flows already equal to git and leaves them alone.

Until step 3 the change exists only on the PVC. It survives restarts, but the
next push that changes the flows replaces it; the replaced flows are kept under
`.gitops/aside/` on the PVC, and the pod's log says so.

## Changing a flow in git

1. `nodered/bin/nr diff`. If the editor has changes git does not, `nr pull`
   them first, or step 4 will set them aside.
2. Edit `flows/NN-*.json`.
3. `nodered/bin/nr check`: the same validation the pod runs, plus the env
   references against the sealed Secret.
4. Commit, push. Argo restarts Node-RED and `gitops-seed` writes the flows.
5. `nodered/bin/nr status` says what `gitops-seed` did; `nr diff` should print
   that live and git match.

## Adding a flow

In the editor: add a tab, build it, Deploy, `nr pull`. The tab gets the next
file number.

In git:

- A new file `flows/NN-<name>.json`, `NN` one past the highest: a JSON array
  holding one `{"type": "tab", "id": ..., "label": ...}` node and the tab's
  nodes, each with `"z"` set to the tab's id and `x`/`y` so it renders.
- Every id unique across all files. Node-RED's own form is 16 hex characters:
  `node -e 'console.log(require("crypto").randomBytes(8).toString("hex"))'`.
- Reuse the config nodes in `00-config.json` rather than adding new ones: MQTT
  broker `91c98ebe.dba36` (mqttgateway), Telegram bot `df4b613e.56659`.
  A new config node that needs a credential (a token, a password) has to have
  it typed into the editor once; see "Credentials".
- Add the file to the `nodered-flows` list in `kustomization.yaml` (only listed
  files reach the pod; `nr check` fails until it is there).
- `nr check`, commit, push.

## What happens when the pod starts

`gitops-seed` compares three versions of the flows, by content (key order,
node order and formatting do not count): **git** (the ConfigMap), **live**
(`/nodered/data/flows.json`) and **base**, what it last applied from git
(`.gitops/flows.base` on the PVC).

| Situation | What it does |
|---|---|
| live == git | nothing |
| git == base, live differs | keeps live: editor changes not pulled yet (WARN) |
| live == base, git differs | writes git |
| all three differ | saves live to `.gitops/aside/flows-<time>.json`, writes git (WARN) |
| no or unreadable `flows.json` | writes git (an unreadable one is saved aside first) |
| git's flows fail validation | leaves live alone (ERROR) |

The palette follows the same rules with `package.json` + `package-lock.json`,
and only runs `npm ci` when git's palette changed (or `node_modules` is
missing). So a restart never needs the internet, only a palette change does.
Before `npm ci` it archives `node_modules`, and if the install fails (no
network, say) it puts the old palette back and retries at the next start.

It never touches `flows_cred.json`, `.config.*.json`, `alexa-token` or
`cronplusdata/`, and it always lets Node-RED start: a bad commit leaves the
running flows in place rather than leaving the house without automation. That
is why `nr check` before a push, and `nr status` after it, matter: the pod
stays green either way. `nr status` reads `.gitops/last-run.json`; the full log
is `kubectl -n nodered logs deploy/nodered -c gitops-seed`.

## Sealed values

The public repo must not carry the gate and door codes or the Telegram chat
id, so they live in the SealedSecret `nodered-env` and reach Node-RED as
environment variables. In the editor these show as the variable's name: a
switch rule with typed input `env` and value `FRONT_KEYPAD_UNLOCK_FRONT_GATE`
compares against that variable's value.

| Variable | Used by |
|---|---|
| `FRONT_KEYPAD_DOORBELL_1`, `_2` | Front Gate: ring the speakers |
| `FRONT_KEYPAD_UNLOCK_FRONT_GATE` | Front Gate: unlock the front gate |
| `FRONT_KEYPAD_CAR_GATE_AJAR`, `FRONT_KEYPAD_CAR_GATE_OPEN` | Front Gate: car gate |
| `HALL_KEYPAD_UNLOCK_FRONT_GATE_1`, `_2` | Hall Keypad: unlock the front gate |
| `HALL_KEYPAD_CAR_GATE_OPEN`, `HALL_KEYPAD_CAR_GATE_AJAR` | Hall Keypad: car gate |
| `HALL_KEYPAD_SPARE_1`, `_2` | Hall Keypad: two rules wired to nothing |
| `COURTYARD_RF_CAR_GATE_OPEN_1`, `_2`, `COURTYARD_RF_CAR_GATE_AJAR` | Courtyard RF sensor: car gate |
| `TELEGRAM_CHAT_ID` | every Telegram message (Garden, Front door, Last Will) |

How to read one in a node: switch/change/inject typed input `env`;
`{{env.TELEGRAM_CHAT_ID}}` in a template; `env.get("TELEGRAM_CHAT_ID")` in a
function (a string: wrap it in `Number()` where a number is needed).

To change a value or add one, re-seal (sealing is local; it only fetches the
controller's public certificate):

```bash
cd nodered
read -rs VALUE
printf %s "$VALUE" | kubectl create secret generic nodered-env -n nodered \
    --dry-run=client --from-file=FRONT_KEYPAD_UNLOCK_FRONT_GATE=/dev/stdin -o json \
  | kubeseal --merge-into sealed-secret.yaml
unset VALUE
```

`--merge-into` rewrites the whole file, so keep explanations here rather than
as comments in it; the `sync-wave: "-1"` annotation (the Secret is applied
before the Deployment) survives. Then bump `sealed-env-revision` in
`deployment.yaml` in the same commit: a
changed Secret restarts nothing, and Node-RED reads its environment only at
start. A new variable also needs `nr check` to pass (every variable a node
reads must be in the Secret).

The home coordinates in the two `nighttime` nodes ("Polima") are rounded to
two decimals, about a kilometre, rather than sealed: that node's editor
rejects a `${VAR}` value, which would make every deploy ask to confirm
"improperly configured" nodes. Sunrise and sunset move by under a second.

## Credentials

The Telegram bot token, Pushover keys, AWS key pair and VRM token are in
`flows_cred.json` on the PVC, encrypted with `_credentialSecret` from
`.config.runtime.json`. They are not in git: they are entered and changed in
the editor only.

- They are keyed by config-node id. Never change the id of a config node in
  `00-config.json`, and never replace one with a copy: its credential would be
  orphaned.
- Do not set `credentialSecret` in `settings.js`. Node-RED would re-encrypt
  `flows_cred.json` with it and delete `_credentialSecret`.
- They are not reproducible from git: losing the PVC means typing them in
  again.

## The palette

Install, update or remove nodes from the editor's Manage palette, then
`nr pull` (it carries `package.json` and `package-lock.json`). Or in git: edit
`palette/package.json`, run `npm install --package-lock-only` in `palette/`,
push; `gitops-seed` runs `npm ci` at the next start. Never run npm inside the
pod: that is a second writer on the userDir.

## Context

`contextStorage` in `settings.js` has two stores. `default` is memory, as it
always was: `flow.get(k)` and `global.get(k)` (`global.isNight` included) are
lost on a restart, as before. `file` (`localfilesystem`, under
`/nodered/data/context/`, flushed every 30 s and on a clean stop) is opt-in,
by naming it: `flow.get(k, 'file')`. Use it for state a restart must not lose;
the VMC tab's night low-flow controller is the first user. Like the
credentials, it lives only on the PVC, and `gitops-seed` leaves it alone.

`configmap.yaml` is a plain ConfigMap, not a generated one, so a change to
`settings.js` alone does not roll the pod: push it with a flow change, or
restart Node-RED yourself.

## Traps

- **Every push that touches `flows/`, `palette/` or `gitops/` restarts
  Node-RED** (~30 s with no automation; `once` injects fire again; retained MQTT
  messages replay, which the front-door flow already ignores).
- **One Node-RED at a time.** The Deployment is `Recreate`: a rolling update on
  this RWX volume would run two Node-REDs, both on MQTT and both running crons.
  Never `kubectl scale` it (Argo reverts that in seconds anyway) and never write
  into `/nodered/data` while a pod runs. `/data/flows.json` in the container is
  a stale decoy; the live file is `/nodered/data/flows.json`.
- **Tab order is the file names.** Renaming a tab in the editor does not rename
  its file, and reordering tabs in the editor is not carried into git.
- **`nr pull` refuses when it cannot read the Secret** (wrong kube context):
  without the values it cannot tell whether a code is about to go public.
  `--skip-secret-check` exists only for pulling from a file.
- **One-character codes** (the doorbell and two RF codes) are caught only as
  literal switch rule values, not in comment text.
- **`kustomization.yaml` is load-bearing.** Without it Argo falls back to
  directory mode and tries to read `flows/*.json` as Kubernetes manifests.
- **The generated ConfigMaps are server-side applied.** `package-lock.json`
  alone is over the 256 KiB a client-side apply keeps in its last-applied
  annotation, and the flows are on their way there.
- **The palette's git dependency.** `node-red-contrib-alexa-cakebaked` comes
  from GitHub, not npm, and the lock records it as `git+ssh`. npm tries https
  first for GitHub, but no palette install has been exercised in the pod yet:
  watch `nr status` after the first palette change.

## Verifying a change

After a push and Argo's sync:

```bash
nodered/bin/nr status
nodered/bin/nr diff
kubectl -n nodered logs deploy/nodered -c nodered | grep -iE 'warn|error|connected'
```

`status` should say `in-sync` or `updated` (or `replaced-live` the first time),
and `diff` that live and git match.

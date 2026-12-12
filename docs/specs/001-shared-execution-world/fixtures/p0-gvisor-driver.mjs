import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

const scope = { context: 'docker-desktop', node: 'desktop-control-plane' }
const uidPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const idPattern = /^[a-f0-9]{64}$/
const uidOf = pod => {
  const uid = pod.metadata.uid
  assert.match(uid, uidPattern)
  return uid
}

async function command(binary, args, { input, signal = AbortSignal.timeout(30_000) } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, args, { signal, windowsHide: true })
    const stdout = []
    const stderr = []
    proc.stdout.on('data', bytes => stdout.push(bytes))
    proc.stderr.on('data', bytes => stderr.push(bytes))
    proc.once('error', reject)
    proc.stdin.on('error', reject)
    proc.once('close', code => {
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'))
      else reject(new Error(`${binary} exited ${code}: ${Buffer.concat(stderr).toString('utf8').slice(-2048)}`))
    })
    proc.stdin.end(input)
  })
}

/** Operator probe using a disposable namespace and the local node observer. */
export async function withDockerDesktopProbe(sourcePath, { image, imageId, workspaceRoot = '/workspace' }, run) {
  const source = sourcePath?.replaceAll('\\', '/')
  assert.match(source ?? '', /^[dD]:\/[a-zA-Z0-9/_.-]+$/)
  assert.ok(!source.split('/').includes('..'))
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/)
  assert.match(workspaceRoot, /^\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/)
  assert.ok(!workspaceRoot.split('/').includes('..'))
  const runId = randomUUID()
  const ns = `seamfold-p0-${runId}`
  const peerNamespace = `${ns}-peer`
  const peerPort = 8080
  const peerLabel = 'network-probe'
  const proof = randomUUID()
  const observer = `/usr/local/bin/${ns}-observer`
  const stage = `/mnt/host/d${source.slice(2)}`
  const denyAll = {
    apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy',
    metadata: { name: 'deny-all', labels: { 'seamfold.run': runId } },
    spec: { podSelector: {}, policyTypes: ['Ingress', 'Egress'] },
  }
  const quota = {
    apiVersion: 'v1', kind: 'ResourceQuota',
    metadata: { name: 'execution-pods', labels: { 'seamfold.run': runId } },
    spec: { hard: { pods: '1' } },
  }
  let quotaVerified = false
  let peerIP
  let egressVerified = false

  function kubectl(args, options, namespace = ns) {
    return command(process.platform === 'win32' ? 'kubectl' : 'kubectl.exe', ['--context', scope.context, '-n', namespace, ...args], options)
  }

  const labels = { 'seamfold.run': runId }
  const namespaceSelector = name => ({ matchLabels: { 'kubernetes.io/metadata.name': name } })
  const namespaceManifest = name => ({
    apiVersion: 'v1', kind: 'Namespace',
    metadata: { name, labels: { ...labels, 'pod-security.kubernetes.io/enforce': 'restricted' } },
  })
  const make = (manifest, namespace = ns, signal) => kubectl(['create', '-f', '-'], { input: JSON.stringify(manifest), signal }, namespace)

  async function removeOwnedNamespace(name) {
    const result = await kubectl(['get', 'namespace', name, '--ignore-not-found', '-o', 'json'])
    if (!result) return
    assert.equal(JSON.parse(result).metadata.labels['seamfold.run'], runId)
    await kubectl(['delete', 'namespace', name, '--wait=true', '--timeout=25s'])
  }

  function wsl(script, signal) {
    const input = Buffer.from(script, 'utf8').toString('base64')
    return command('wsl.exe', ['-d', 'docker-desktop', '-u', 'root', '--cd', '/', '--', 'sh', '-c', 'base64 -d | sh'], { input, signal })
  }

  function node(script, signal) {
    // Scripts here are fixed fixture operations with locally validated IDs.
    const payload = Buffer.from(`set -eu\n${script}\n`, 'utf8').toString('base64')
    return wsl(`set -eu
  k=$(pidof kubelet)
  case "$k" in ''|*[!0-9]*) exit 1;; esac
  printf '%s' '${payload}' | base64 -d | nsenter -t "$k" -m -p -u -i -n -r -w -- /bin/sh`, signal)
  }

  const restricted = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } }
  const securityContext = { runAsNonRoot: true, runAsUser: 65534, runAsGroup: 65534, fsGroup: 65534, seccompProfile: { type: 'RuntimeDefault' } }
  const escapeArgument = value => value.replaceAll('$', () => '$$')

  function podSpec(name, call) {
    assert.match(name, /^[a-z][a-z0-9-]*[a-z0-9]$/)
    assert.ok(name.length < 30)
    assert.ok(call.mode === 'read-only' || call.mode === 'workspace-write')
    assert.ok(call.cwd === workspaceRoot || call.cwd.startsWith(`${workspaceRoot}/`))
    assert.ok(call.stdin === undefined || call.stdin.length === 0, 'non-empty model stdin needs a separate audited projection')
    const command = [
      '/bin/sh', '-ec', 'while [ ! -f /control/start ]; do sleep 0.1; done; cd -- "$1"; shift; exec "$@"',
      'seamfold-probe', call.cwd, ...call.argv,
    ].map(escapeArgument)
    const env = Object.entries(call.env ?? {}).map(([name, value]) => ({ name, value: escapeArgument(value) }))
    return {
      apiVersion: 'v1', kind: 'Pod', metadata: { name, labels: { 'seamfold.run': runId } },
      spec: {
        nodeName: scope.node, runtimeClassName: 'gvisor', restartPolicy: 'Never',
        automountServiceAccountToken: false, enableServiceLinks: false, activeDeadlineSeconds: 120,
        terminationGracePeriodSeconds: 3, securityContext,
        containers: [
          {
            name: 'command', image, imagePullPolicy: 'Never', securityContext: restricted,
            command, env,
            volumeMounts: [
              { name: 'projection', mountPath: workspaceRoot, readOnly: call.mode === 'read-only' },
              { name: 'control', mountPath: '/control', readOnly: true },
              { name: 'scratch-mask', mountPath: '/tmp', readOnly: true },
              { name: 'scratch-mask', mountPath: '/dev/shm', readOnly: true },
            ],
          },
          { name: 'keeper', image, imagePullPolicy: 'Never', securityContext: restricted, command: ['sleep', '130'] },
        ],
        volumes: ['projection', 'control', 'scratch-mask'].map(name => ({ name, emptyDir: { sizeLimit: '8Mi' } })),
      },
    }
  }

  async function startNetworkPeer() {
    await make({
      apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'probe-ingress', labels },
      spec: {
        podSelector: {}, policyTypes: ['Ingress', 'Egress'],
        ingress: [{ from: [{ namespaceSelector: namespaceSelector(ns) }], ports: [{ protocol: 'TCP', port: peerPort }] }],
      },
    }, peerNamespace)
    await make({
      apiVersion: 'v1', kind: 'Pod', metadata: { name: peerLabel, labels: { ...labels, 'seamfold.probe': peerLabel } },
      spec: {
        nodeName: scope.node, runtimeClassName: 'gvisor', restartPolicy: 'Never',
        automountServiceAccountToken: false, enableServiceLinks: false, activeDeadlineSeconds: 1_200,
        terminationGracePeriodSeconds: 3, securityContext,
        containers: [{
          name: 'peer', image, imagePullPolicy: 'Never', securityContext: restricted,
          command: ['/bin/sh', '-ec', `
            printf '#!/bin/sh\nIFS= read -r request\nwhile IFS= read -r line; do [ "$line" = "$(printf "\\r")" ] && break; done\nprintf "HTTP/1.0 200 OK\\r\\nContent-Length: ${proof.length}\\r\\n\\r\\n${proof}"\n' > /probe/reply
            chmod 0755 /probe/reply
            exec busybox nc -lk -p "$1" -e /probe/reply`, 'network-probe', String(peerPort)],
          readinessProbe: { exec: { command: ['busybox', 'wget', '-Y', 'off', '-T', '2', '-qO-', `http://127.0.0.1:${peerPort}/`] } },
          volumeMounts: [{ name: 'probe', mountPath: '/probe' }],
        }],
        volumes: [{ name: 'probe', emptyDir: { sizeLimit: '1Mi' } }],
      },
    }, peerNamespace)
    await kubectl(['wait', '--for=condition=Ready', `pod/${peerLabel}`, '--timeout=45s'], { signal: AbortSignal.timeout(50_000) }, peerNamespace)
    const peer = JSON.parse(await kubectl(['get', 'pod', peerLabel, '-o', 'json'], {}, peerNamespace))
    assert.equal(peer.metadata.labels['seamfold.run'], runId)
    assert.equal(peer.spec.runtimeClassName, 'gvisor')
    containerId(peer, 'peer')
    assert.ok(isIPv4(peer.status.podIP), 'the network probe requires a peer IPv4 address')
    peerIP = peer.status.podIP
  }

  async function verifyEgress(name, signal) {
    const url = `http://${peerIP}:${peerPort}/`
    const exec = args => kubectl(['exec', name, '-c', 'command', '--', ...args], { signal })
    if (!egressVerified) {
      // Before seeding the projection, briefly allow only our synthetic peer.
      const policy = 'allow-probe-peer'
      await make({
        apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: policy, labels },
        spec: {
          podSelector: { matchLabels: labels }, policyTypes: ['Egress'],
          egress: [{
            to: [{ namespaceSelector: namespaceSelector(peerNamespace), podSelector: { matchLabels: { 'seamfold.probe': peerLabel } } }],
            ports: [{ protocol: 'TCP', port: peerPort }],
          }],
        },
      }, ns, signal)
      try {
        const reply = await exec(['/bin/sh', '-ec', `
          for attempt in 1 2 3 4 5; do
            if reply=$(busybox wget -Y off -T 2 -qO- "$1"); then printf "%s" "$reply"; exit 0; fi
            sleep 1
          done
          exit 1`, 'network-probe', url])
        assert.equal(reply, proof, 'the positive control did not reach the synthetic peer')
      } finally {
        await kubectl(['delete', 'networkpolicy', policy, '--wait=true'])
      }
      await verifyNamespacePolicy(signal)
    }
    const result = await exec(['/bin/sh', '-ec', `
      blocked=0
      for attempt in 1 2 3 4 5; do
        if reply=$(busybox wget -Y off -T 2 -O- "$1" 2>&1); then
          blocked=0
          continue
        fi
        case "$reply" in
          *'timed out'*|*'Operation not permitted'*) blocked=$((blocked+1));;
          *) printf "%s\n" "$reply" >&2; exit 2;;
        esac
        if [ "$blocked" -eq 2 ]; then printf blocked; exit 0; fi
      done
      exit 1`, 'network-probe', url])
    assert.equal(result, 'blocked', 'the candidate Pod can still reach the synthetic peer')
    const peerReply = await kubectl(['exec', peerLabel, '-c', 'peer', '--', 'busybox', 'wget', '-Y', 'off', '-T', '2', '-qO-',
      `http://127.0.0.1:${peerPort}/`], { signal }, peerNamespace)
    assert.equal(peerReply, proof, 'the synthetic peer stopped responding during the negative control')
    if (!egressVerified) process.stderr.write('P0 candidate egress: peer reachable with the probe rule, blocked after removal\n')
    egressVerified = true
  }

  async function verifyNamespacePolicy(signal) {
    const policies = JSON.parse(await kubectl(['get', 'networkpolicies', '-o', 'json'], { signal })).items
    assert.equal(policies.length, 1, 'unexpected network policies in probe namespace')
    assert.equal(policies[0].metadata.labels['seamfold.run'], runId)
    assert.deepEqual(policies[0].spec.podSelector, {})
    assert.deepEqual([...policies[0].spec.policyTypes].sort(), ['Egress', 'Ingress'])
    assert.deepEqual(policies[0].spec.ingress ?? [], [])
    assert.deepEqual(policies[0].spec.egress ?? [], [])
  }

  function verifyAdmittedPod(pod, expected) {
    const { spec } = pod
    assert.equal(pod.metadata.labels['seamfold.run'], runId)
    assert.equal(spec.nodeName, scope.node)
    assert.equal(spec.runtimeClassName, 'gvisor')
    assert.equal(spec.automountServiceAccountToken, false)
    assert.equal(spec.enableServiceLinks, false)
    assert.equal(spec.restartPolicy, 'Never')
    assert.equal(spec.activeDeadlineSeconds, expected.activeDeadlineSeconds)
    for (const setting of ['hostNetwork', 'hostPID', 'hostIPC', 'shareProcessNamespace']) {
      assert.equal(Boolean(spec[setting]), false, `unexpected Pod setting ${setting}`)
    }
    assert.deepEqual(spec.securityContext, expected.securityContext)
    assert.deepEqual(spec.volumes, expected.volumes)
    assert.deepEqual(spec.initContainers ?? [], [])
    assert.deepEqual(spec.ephemeralContainers ?? [], [])
    assert.equal(spec.containers.length, expected.containers.length)
    for (let index = 0; index < spec.containers.length; index++) {
      const container = spec.containers[index]
      const declared = expected.containers[index]
      for (const setting of ['name', 'image', 'imagePullPolicy', 'command', 'securityContext']) {
        assert.deepEqual(container[setting], declared[setting], `unexpected ${container.name} setting ${setting}`)
      }
      assert.deepEqual(container.args ?? [], [])
      assert.deepEqual(container.envFrom ?? [], [])
      assert.deepEqual(container.env ?? [], declared.env ?? [])
      assert.deepEqual(container.volumeDevices ?? [], [])
      assert.deepEqual(
        (container.volumeMounts ?? []).map(mount => ({ ...mount, readOnly: Boolean(mount.readOnly) })),
        declared.volumeMounts ?? [],
      )
    }
  }

  function containerId(pod, name) {
    const status = pod.status.containerStatuses.find(status => status.name === name)
    assert.equal(status.imageID, imageId)
    const id = status.containerID.replace(/^containerd:\/\//, '')
    assert.match(id, idPattern)
    return id
  }

  function create(name, call, projection, { cancellation, output, expectedLog, runningMarker } = {}) {
    let uid
    let id
    let keeper
    let volume
    const getPod = async signal => JSON.parse(await kubectl(['get', 'pod', name, '-o', 'json'], { signal }))

    async function inspect(signal) {
      const facts = await node(`crictl inspect '${id}' | jq -e -c --arg uid '${uid}' '
        .status | select(.labels["io.kubernetes.pod.uid"] == $uid and .metadata.name == "command") |
        {state, exitCode}'`, signal)
      return JSON.parse(facts)
    }

    async function capture(signal) {
      const result = JSON.parse(await node(`${observer} snapshot '${uid}'`, signal))
      assert.match(result.volume, /^\d+:\d+$/)
      if (volume !== undefined) assert.equal(result.volume, volume, 'projection volume changed')
      volume = result.volume
      return result.files.map(file => ({
        path: file.path, body: Buffer.from(file.body, 'base64'), device: BigInt(file.device),
        inode: BigInt(file.inode), ctimeNs: BigInt(file.ctimeNs),
      }))
    }

    return {
      async prepare(signal) {
        await verifyNamespacePolicy(signal)
        const manifest = podSpec(name, call)
        const created = JSON.parse(await kubectl(['create', '-f', '-', '-o', 'json'], { input: JSON.stringify(manifest), signal }))
        uid = uidOf(created)
        await kubectl(['wait', '--for=condition=Ready', `pod/${name}`, '--timeout=20s'], { signal })
        const pod = await getPod(signal)
        assert.equal(uidOf(pod), uid)
        verifyAdmittedPod(pod, manifest.spec)
        if (!quotaVerified) {
          const second = podSpec('quota-probe', call)
          await assert.rejects(
            kubectl(['create', '--dry-run=server', '-f', '-'], { input: JSON.stringify(second), signal }),
            /Forbidden.*exceeded quota: execution-pods.*requested: pods=1.*used: pods=1.*limited: pods=1/s,
          )
          quotaVerified = true
        }
        id = containerId(pod, 'command')
        keeper = containerId(pod, 'keeper')
        await node(`runsc --root=/run/containerd/runsc/k8s.io state '${id}' | jq -e --arg uid '${uid}' --arg id '${id}' '
          select(.id == $id and .status == "running" and .annotations["io.kubernetes.cri.sandbox-uid"] == $uid)'`, signal)
        const mounts = await kubectl(['exec', name, '-c', 'command', '--', 'cat', '/proc/mounts'], { signal })
        for (const mount of [{ mountPath: '/', readOnly: true }, ...manifest.spec.containers[0].volumeMounts]) {
          const line = mounts.split('\n').find(line => line.split(' ')[1] === mount.mountPath)
          assert.ok(line, `missing mount ${mount.mountPath}`)
          assert.equal(line.split(' ')[3].split(',')[0], mount.readOnly ? 'ro' : 'rw')
        }
        await verifyEgress(name, signal)
        const prefix = `${projection.revision.workspace}/`
        const seed = projection.files.map(file => {
          assert.ok(file.key.startsWith(prefix))
          return { path: file.key.slice(prefix.length), body: Buffer.from(file.body).toString('base64') }
        })
        const encoded = Buffer.from(JSON.stringify(seed)).toString('base64')
        assert.ok(encoded.length < 4096, 'only small synthetic fixtures are supported by this bridge')
        await node(`printf '%s' '${encoded}' | base64 -d | ${observer} seed '${uid}'`, signal)
        return capture(signal)
      },
      async execute(signal) {
        let markerObserved = false
        await node(`${observer} release-start-gate '${uid}'`, signal)
      if (process.env.SEAMFOLD_P0_TRACE) process.stderr.write(`p0-ssh pod released ${name} ${uid} ${id}\n`)
        for (;;) {
          signal.throwIfAborted()
          const facts = await inspect(signal)
        if (process.env.SEAMFOLD_P0_TRACE) process.stderr.write(`p0-ssh command state ${name}: ${JSON.stringify(facts)}\n`)
          if (facts.state === 'CONTAINER_EXITED') {
            if (expectedLog) assert.match(await kubectl(['logs', name, '-c', 'command'], { signal }), expectedLog)
            if (output) {
              const logs = await node(`head -c 65537 '/var/log/pods/${ns}_${name}_${uid}/command/0.log'`, signal)
              assert.ok(Buffer.byteLength(logs) <= 65536, 'synthetic output exceeded the probe bound')
              for (const line of logs.split('\n')) {
                if (!line) continue
                const frame = /^\S+ (stdout|stderr) ([FP]) (.*)$/.exec(line)
                assert.ok(frame, 'invalid CRI log frame')
                output(frame[1], Buffer.from(frame[3] + (frame[2] === 'F' ? '\n' : '')))
              }
            }
            return { exitCode: facts.exitCode, signal: null }
          }
          assert.equal(facts.state, 'CONTAINER_RUNNING')
          if (cancellation || (runningMarker && !markerObserved)) {
            const log = await kubectl(['logs', name, '-c', 'command'], { signal })
            if (runningMarker && !markerObserved && log.includes(runningMarker.text)) {
              markerObserved = true
              await runningMarker.observed()
            }
            if (cancellation && log.includes('cancellation-write-complete')) {
              cancellation.abort(new Error('synthetic user cancellation'))
              signal.throwIfAborted()
            }
          }
          await delay(200, undefined, { signal })
        }
      },
      async stopAndConfirm(signal) {
        if (!id || !keeper || !uid) return false
        if ((await inspect(signal)).state === 'CONTAINER_RUNNING') await node(`crictl stop -t 2 '${id}'`, signal)
        for (;;) {
          signal.throwIfAborted()
          if ((await inspect(signal)).state === 'CONTAINER_EXITED') {
            const proof = await node(`
              tasks=$(ctr -n k8s.io tasks ls)
              if printf '%s\n' "$tasks" | awk -v id='${id}' '$1 == id {found=1} END {exit !found}'; then exit 0; fi
              printf '%s\n' "$tasks" | awk -v id='${keeper}' '$1 == id && $3 == "RUNNING" {found=1} END {exit !found}'
              if facts=$(runsc --root=/run/containerd/runsc/k8s.io state '${id}' 2>&1); then exit 0; fi
              printf '%s' "$facts" | grep -F 'file does not exist' >/dev/null
              printf 'exited'`, signal)
            if (proof.trim() === 'exited') return true
          }
          await delay(200, undefined, { signal })
        }
      },
      capture,
      async dispose(signal) {
        assert.equal(uidOf(await getPod(signal)), uid, 'Pod identity changed before cleanup')
        await kubectl(['delete', 'pod', name, '--wait=true', '--timeout=15s'], { signal })
      },
    }
  }

  await make(namespaceManifest(ns))
  let observerInstalled = false
  try {
    await make(namespaceManifest(peerNamespace))
    for (const manifest of [denyAll, quota]) await make(manifest)
    await startNetworkPeer()
    await kubectl(['wait', '--for=jsonpath={.status.hard.pods}=1', 'resourcequota/execution-pods', '--timeout=15s'])
    await wsl(`set -eu\nk=$(pidof kubelet)\ncase "$k" in ''|*[!0-9]*) exit 1;; esac\ntest ! -e /proc/$k/root${observer}\ninstall -m 0755 '${stage}' /proc/$k/root${observer}`)
    observerInstalled = true
    return await run({ create })
  } finally {
    try {
      await removeOwnedNamespace(ns)
    } finally {
      try {
        await removeOwnedNamespace(peerNamespace)
      } finally {
        if (observerInstalled) await node(`rm -f '${observer}'`)
      }
    }
  }
}

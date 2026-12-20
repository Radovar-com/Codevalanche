/** The shared sampler labels its root as Node. A native-root observation must
 * be projected separately; it must never enter the Node aggregate. */
export function nativeIngressSample(sample, pid) {
  const row = sample.processes.find(row => row.pid === pid)
  return row ? { ...row, role: 'native-ingress', capturedAt: sample.at } : null
}

export function observedProcessSnapshot(rows, {
  runnerDescendants,
  packageLineage,
  packageOwnedPids,
  packageRootPids,
  uid,
}) {
  return rows
    .filter((row) => (runnerDescendants.has(row.pid) || packageLineage.has(row.pid))
      && (uid === undefined || row.uid === uid))
    .map((row) => ({
      ...row,
      packageOwned: packageOwnedPids.has(row.pid),
      packageExecutableRoot: packageRootPids.has(row.pid),
    }));
}

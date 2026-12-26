/** What a second browser tab shows while the first has AxiomForge. It opens by itself after that. */
export function AlreadyOpen() {
  return (
    <main className="already-open" role="status">
      <h1>AxiomForge is already open</h1>
      <p>It’s open in another tab. Close that tab to continue here.</p>
    </main>
  );
}

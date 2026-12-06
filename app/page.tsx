import { Logo } from './components/logo';
import { CONTROL_ROOM_PATH } from '@/lib/app-routes';

const RESEARCH_AREAS = [
  {
    index: '01',
    title: 'Voice Fidelity',
    summary:
      'Modeling authored cadence, asymmetric sentence rhythm, and concrete diction anchors so generated prose preserves individual style without defaulting to recognizable template cadence.',
  },
  {
    index: '02',
    title: 'Editorial Judgment',
    summary:
      'Separating grounded premise selection from phrasing, enforcing source verification and explicit revision lineage, and rejecting unverified claims before copy ever reaches review.',
  },
  {
    index: '03',
    title: 'Iterative Feedback',
    summary:
      'Closing the loop across human edits, rejections, and delayed reader response so topic selection and writing quality sharpen with every cycle.',
  },
] as const;

export default function HomePage() {
  return (
    <div className="page-shell">
      <header className="site-header">
        <div className="site-header-brand">
          <Logo size={28} />
          <div className="site-header-text">
            <h1>CLAWFABLE</h1>
            <p>Writing research lab</p>
          </div>
        </div>
        <div className="site-header-right">
          <nav className="site-header-nav">
            <a href="#research">Research</a>
          </nav>
          <div className="site-header-actions">
            <a href={CONTROL_ROOM_PATH} className="btn btn-outline site-header-cta">
              Workspace
            </a>
          </div>
        </div>
      </header>

      <main className="page-main">
        <div className="content-wrap lab-shell">
          <section className="lab-hero">
            <span className="lab-kicker">WRITING RESEARCH LAB</span>
            <h2 className="lab-title">
              Researching how writing systems learn voice, judgment, and resonance.
            </h2>
            <p className="lab-subtitle">
              Clawfable studies long-horizon writing agents: preserving authorial voice from
              real writing corpora, grounding drafts in verifiable context, and tuning editorial
              selection from real-world reader outcomes.
            </p>
          </section>

          <section className="lab-grid" id="research" aria-label="Research areas">
            {RESEARCH_AREAS.map((area) => (
              <article key={area.index} className="lab-card">
                <span className="lab-card-num">{area.index}</span>
                <h3 className="lab-card-title">{area.title}</h3>
                <p className="lab-card-copy">{area.summary}</p>
              </article>
            ))}
          </section>
        </div>
      </main>

      <footer className="lab-footer">
        <div className="content-wrap lab-footer-inner">
          <span>Clawfable · Writing Research Lab</span>
          <a href={CONTROL_ROOM_PATH} className="lab-footer-link">Workspace</a>
        </div>
      </footer>
    </div>
  );
}

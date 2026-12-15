import { LabFrame } from './components/lab-frame';

const RESEARCH_AREAS = [
  {
    title: 'Voice fidelity',
    question: 'What makes a writer recognizable across different topics?',
    detail:
      'We compare a model’s first draft with the writer’s revision. Repeated changes to sentence length, tone, and the placement of concrete details give us a way to describe the writer’s preferences.',
    sketch: Array.from({ length: 11 }, (_, i) => (
      <path key={i} d={`M2 26 Q14 ${-20 + i * 9.2} 28 26 T54 26 T80 26`} />
    )),
  },
  {
    title: 'Editorial judgment',
    question: 'Can a model tell a new idea from a rephrased claim?',
    detail:
      'We compare the premise of a proposed piece with recent writing on the same subject. We then check whether the sources support each factual claim and whether that evidence is still current.',
    sketch: Array.from({ length: 9 }, (_, i) => (
      <path key={i} d={`M3 ${6 + i * 5}L41 ${46 - i * 5}L79 ${6 + i * 5}`} />
    )),
  },
  {
    title: 'Iterative feedback',
    question: 'How should a model weigh edits against reader response?',
    detail:
      'We track what the writer accepts, rewrites, or discards. Separately, we compare how often readers share published pieces on the same topic. A popular piece can inform topic selection without becoming a template for the writer’s voice.',
    sketch: Array.from({ length: 12 }, (_, i) => (
      <ellipse key={i} cx="41" cy="26" rx="34" ry="13" transform={`rotate(${i * 5 - 27.5} 41 26)`} />
    )),
  },
];

export default function HomePage() {
  return (
    <LabFrame>
      <main>
        <section className="lab-hero" aria-labelledby="lab-title">
          <div>
            <p className="lab-eyebrow">Independent AI research</p>
            <h1 id="lab-title">Writing<br />Research Lab</h1>
            <p className="lab-abstract">
              Clawfable studies how language models learn a writer’s voice and editorial
              judgment from drafts, revisions, and reader response.
            </p>
          </div>
          <figure className="lab-figure">
            <img src="/style-space.svg" width="600" height="372"
              alt="A blue wireframe surface folded over itself along two latent dimensions." />
            <figcaption><span>Fig. 1</span> Authorial style as a latent manifold</figcaption>
          </figure>
        </section>

        <section className="lab-section" id="research" aria-labelledby="research-heading">
          <h2 id="research-heading">Research areas</h2>
          {RESEARCH_AREAS.map((area, index) => (
            <details className="lab-area" key={area.title}>
              <summary>
                <span className="lab-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                <svg aria-hidden="true" className="lab-sketch" viewBox="0 0 82 52" fill="none"
                  stroke="currentColor" strokeWidth="1">{area.sketch}</svg>
                <span className="lab-area-title">{area.title}</span>
                <span className="lab-question">{area.question}</span>
                <span className="lab-toggle" aria-hidden="true" />
              </summary>
              <p>{area.detail}</p>
            </details>
          ))}
        </section>

        <section className="lab-section lab-methods" id="methods" aria-labelledby="methods-heading">
          <div>
            <h2 id="methods-heading">Methods</h2>
            <figure className="lab-example">
              <del>It was a cold morning.</del><br />
              The ink froze in my pen.
              <figcaption><span>Fig. 2</span> Example of a revised opening</figcaption>
            </figure>
          </div>
          <div>
            <h3>Paired revisions</h3>
            <p>
              We compare each draft with the author’s revision. In Figure 2, cutting one
              sentence moves a concrete observation to the opening. We track whether
              the writer makes the same kind of edit across different drafts.
            </p>
            <h3>Within-topic comparisons</h3>
            <p>
              For pieces on the same topic, we compare openings and structure using
              median reposts per 1,000 impressions. We wait at least 18 hours after publication
              and require three or more pieces per group. The comparison alone cannot tell
              us why readers shared a piece.
            </p>
          </div>
        </section>
      </main>
    </LabFrame>
  );
}

import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import Layout from '@theme/Layout';
import type {ReactNode} from 'react';

import styles from './index.module.css';

const claims: Array<{title: string; body: string}> = [
  {title: 'Local', body: 'One SQLite file on your disk. Nothing is uploaded.'},
  {
    title: 'Searchable',
    body: 'FTS5 over the text of every paste, matches shown as snippets.',
  },
  {
    title: 'Yours',
    body: 'MIT, no account, no relay, no telemetry, no network calls.',
  },
];

export default function Home(): ReactNode {
  return (
    <Layout
      title="Offline pastebin for your desktop"
      description="nib keeps text in one local SQLite file, in a window. No network, no account.">
      <main className={styles.page}>
        <section className={styles.hero}>
          <img
            className={styles.mark}
            src={useBaseUrl('/img/nib-appicon.svg')}
            alt=""
            width={112}
            height={112}
          />
          <h1 className={styles.title}>Text lives here.</h1>
          <p className={styles.lead}>
            An offline pastebin for your desktop. One local store, keyboard
            first, nothing leaving the machine.
          </p>
          <div className={styles.actions}>
            <Link className={styles.primary} to="/docs/spec">
              Read the spec
            </Link>
            <Link
              className={styles.secondary}
              href="https://github.com/Raghav2012Code/nib">
              Source
            </Link>
          </div>
          <pre className={styles.terminal}>
            <code>
              N{'      '}write a paste{'\n'}
              /{'      '}search the store{'\n'}
              Enter{'  '}copy it back
            </code>
          </pre>
        </section>

        <section className={styles.claims}>
          {claims.map((claim) => (
            <div className={styles.claim} key={claim.title}>
              <h2>{claim.title}</h2>
              <p>{claim.body}</p>
            </div>
          ))}
        </section>

        <section className={styles.docs}>
          <h2>Docs</h2>
          <ul>
            <li>
              <Link to="/docs/spec">The spec</Link> — scope, data model, app
              and packaging.
            </li>
            <li>
              <Link to="/docs/plan">The plan</Link> — what each phase built and
              what it proved.
            </li>
            <li>
              <Link to="/docs/design/logo">The mark</Link> and the questions the
              design answers.
            </li>
          </ul>
        </section>
      </main>
    </Layout>
  );
}

import { useState, useRef, useEffect } from "react";
import { createRoot } from "react-dom/client";
import helm from "./helm.svg";
import title from "./title.svg";
import "./style.css";

const sdkVersion = "0.6.0";
const npmPackage = "@techsavvyash/heimdall-sdk";
const repository = "github.com/techsavvyash/heimdall";
const repositoryUrl = `https://${repository}`;
const releaseTag = `sdk/go/v${sdkVersion}`;
const tarball = `techsavvyash-heimdall-sdk-${sdkVersion}.tgz`;

function InstallPanel() {
  const [go, setGo] = useState(false);
  const [status, setStatus] = useState("");
  const code = useRef(null);
  const timer = useRef(null);
  const command = go
    ? `go get ${repository}/sdk/go@v${sdkVersion}`
    : `npm install ${npmPackage}@${sdkVersion}`;

  useEffect(() => {
    setStatus("");
    return () => clearTimeout(timer.current);
  }, [go]);

  async function copy() {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(command);
      setStatus("Copied!");
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code.current);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      setStatus("Selected — press Ctrl/Cmd+C");
    }
    timer.current = setTimeout(() => setStatus(""), 2400);
  }
  return (
    <div className="install" role="group" aria-label={`Install the v${sdkVersion} SDK`}>
      <div className="tabs">
        <button type="button" onClick={() => setGo(false)} aria-pressed={!go}>
          <b>TS</b> TypeScript
        </button>
        <button type="button" onClick={() => setGo(true)} aria-pressed={go}>
          <em>GO</em> Go
        </button>
        <a className="release" href={`${repositoryUrl}/releases/tag/${releaseTag}`}>
          v{sdkVersion} ↗
        </a>
      </div>
      <div className="command">
        <span aria-hidden="true">$</span>
        <code ref={code}>{command}</code>
        <button type="button" className="copy" onClick={copy} aria-label="Copy install command">
          <svg
            width="19"
            height="19"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            aria-hidden="true"
          >
            <rect x="7" y="7" width="11" height="11" rx="1.5" />
            <path d="M13 5V3q0-1-1-1H3q-1 0-1 1v9q0 1 1 1h2" />
          </svg>
        </button>
      </div>
      <div className="hint" hidden={go}>
        <a href={`https://www.npmjs.com/package/${npmPackage}/v/${sdkVersion}`}>View on npm ↗</a>
        {" · "}
        <a download href={`${repositoryUrl}/releases/download/${releaseTag}/${tarball}`}>
          Download tarball
        </a>
      </div>
      <output aria-live="polite">{status}</output>
    </div>
  );
}

// Quartz runs separately during development and shares the site base in builds.
const docsBase = import.meta.env.DEV ? "http://localhost:8080/" : import.meta.env.BASE_URL;

function Homepage() {
  return (
    <>
      <header>
        <nav className="wrap" aria-label="Main">
          <a className="brand" href={import.meta.env.BASE_URL}>
            <img width="38" height="38" src={helm} alt="" />
            Heimdall
          </a>
          <a href="#features">Features</a>
          <a href={docsBase + "documentation"}>Docs</a>
          <a className="agents-link" href={docsBase + "guides/v06-agents"}>
            Agents
          </a>
          <a className="github" href={repositoryUrl}>
            <svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor" aria-hidden="true">
              <path d="M12 0a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.3c-3.3.7-4-1.4-4-1.4-.5-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.9 2.8 1.4 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-6a4.6 4.6 0 0 1 1.3-3.2c-.1-.3-.6-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.7 1.7.2 2.9.1 3.2a4.6 4.6 0 0 1 1.3 3.2c0 4.7-2.8 5.7-5.5 6 .5.4.8 1.1.8 2.2v3.4c0 .3.2.7.8.6A12 12 0 0 0 12 0" />
            </svg>
            GitHub <span>↗</span>
          </a>
        </nav>
      </header>
      <main>
        <section className="hero" aria-labelledby="title">
          <div className="wrap">
            <a className="release-badge" href={docsBase + "guides/v06-changelog"}>
              <i aria-hidden="true" /> v{sdkVersion} <span>What’s new</span> →
            </a>
            <h1 id="title">
              <img src={title} alt="Heimdall" width="520" height="95" />
            </h1>
            <p className="lead">
              Authentication &amp; authorization
              <br />
              for <strong>humans</strong> and <strong>AI agents</strong>.
            </p>
            <p className="intro">
              Add enterprise SSO, workspace permissions, and audit logs to your SaaS backend. Give
              AI agents access scoped to the task.
            </p>
            <div className="actions">
              <a className="primary" href={docsBase + "guides/v06-deployment"}>
                Get started{" "}
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 16 16"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d="M8 1h2v2h2v2h2v2h2v2h-2v2h-2v2h-2v2H8v-2h2v-2h2V9H0V7h12V5h-2V3H8z" />
                </svg>
              </a>
              <a className="secondary" href={docsBase + "documentation"}>
                <svg
                  width="19"
                  height="19"
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  aria-hidden="true"
                >
                  <path d="M10 5Q6 2 1 3v13q5-1 9 1 4-2 9-1V3q-5-1-9 2v12" />
                </svg>
                Read docs
              </a>
            </div>
            <InstallPanel />
          </div>
        </section>
        <section id="features" className="wrap" aria-label="Features">
          <a href={docsBase + "design/enterprise-contract"}>
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path
                fill="#9065e5"
                d="M2 3h4V2h3V1h2v1h3v1h4v9h-2v3h-2v2h-2v1h-1v1H9v-1H8v-1H6v-2H4v-3H2z"
              />
              <path fill="#d6baff" d="M2 3h4V2h3V1h2v1h3v1h4v2h-5V4h-3v12H8v-2H6v-3H4V5H2z" />
              <path fill="#603bc4" d="M5 6h3V5h2v9H9v-2H7V9H5z" />
            </svg>
            <h2>Enterprise identity</h2>
            <p>
              Connect each workspace to its own SAML or OIDC provider and provision users with SCIM.
            </p>
          </a>
          <a href={docsBase + "guides/v06-delegation"}>
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path fill="#69e9ec" d="M9 1h2v4h5v2h2v3h2v4h-2v2h-2v2H4v-2H2v-2H0v-4h2V7h2V5h5z" />
              <path fill="#197f9a" d="M4 16h12v2H4zm0-8h12v6H4z" />
              <path fill="#c4ffff" d="M6 9h2v3H6zm6 0h2v3h-2zM8 1h4v2H8z" />
            </svg>
            <h2>Agent delegation</h2>
            <p>
              Limit delegated access by task, expiry, and depth. Revoking a grant also cuts off its
              descendants.
            </p>
          </a>
          <a href={docsBase + "design/audit-contract"}>
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path fill="#ed9644" d="M1 1h16v2h2v3h-3v11h-2v2H2v-2H0v-3h3V5H1z" />
              <path fill="#ffe291" d="M3 1h13v2h-2v12h-2v2H3v-2h2V3H3z" />
              <path fill="#a55636" d="M6 5h6v1H6zm0 3h6v1H6zm0 3h4v1H6z" />
            </svg>
            <h2>Durable audit logs</h2>
            <p>
              Record every access decision, role change, and ownership transfer. Export events to
              your SIEM.
            </p>
          </a>
        </section>
      </main>
    </>
  );
}

createRoot(document.getElementById("root")).render(<Homepage />);

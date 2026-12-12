const styles = `
:root{color-scheme:light;font:16px/1.55 system-ui,sans-serif;color:#172c34;background:#eef4f2}
*{box-sizing:border-box}
body{margin:0}
header,main{width:min(100% - 2rem,54rem);margin-inline:auto}
header{height:5rem;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #cfded8}
.brand{color:#173732;font-size:1.1rem;font-weight:800;text-decoration:none}
header a:last-child{color:#275e53;font-weight:650}
main{min-height:calc(100vh - 5rem);display:grid;align-content:center;padding-block:3rem}
article{border:1px solid #cfded8;background:#fff;border-radius:1.25rem;padding:clamp(1.5rem,5vw,3.5rem);box-shadow:0 .75rem 3rem #203d3310}
h1{font-size:clamp(2rem,5vw,3.25rem);font-weight:780;letter-spacing:-.052em;line-height:1.08;margin:.35rem 0 1rem}
p{margin:0 0 1rem;color:#43605d}
.workspace{color:#275e53;font-weight:700}
form{margin-block:1.5rem 0}
label{display:block;font-weight:650;margin-block:.75rem .25rem}
input{width:100%;min-height:2.8rem;border:1px solid #92ada5;border-radius:.45rem;padding:.55rem .75rem;font:inherit}
button{border:0;border-radius:.45rem;padding:.65rem 1.1rem;background:#1b6254;color:#fff;font:inherit;font-weight:690;cursor:pointer}
button:hover{background:#134b40}
.secondary{background:#e6eeeb;color:#23433d}
.secondary:hover{background:#d5e4df}
:focus-visible{outline:3px solid #316dcc;outline-offset:3px}
.sign-in{max-width:26rem}
.sign-in button{margin-top:1.25rem}
#status{background:#f0f5f3;border-left:3px solid #347e6d;padding:.75rem 1rem}
#publish-receipt{display:block;overflow-wrap:anywhere;color:#43605d;font-family:ui-monospace,monospace}
.actions{display:flex;flex-wrap:wrap;gap:.75rem}
.actions form{margin:0}
`;

const login = `
<h1>Sign in to Documents</h1>
<p>Use your workspace account to read or publish the field guide.</p>
<form class="sign-in" id="login-form" action="/login" method="post">
<label for="identifier">Email or username</label>
<input id="identifier" name="identifier" autocomplete="username" required maxlength="320">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required maxlength="1024">
<button id="login-submit" type="submit">Sign in</button>
</form>`;

const logout = `<form id="logout-form" method="post" action="/logout">
<button id="logout-submit" type="submit" class="secondary">Sign out</button>
</form>`;

const guide = `
<h1>Workspace field guide</h1>
<p>Use this guide to start a document review and record when a draft is ready to publish.</p>
<div class="actions">
<form id="publish-form" method="post" action="/publish">
<button id="publish-submit" type="submit">Publish document</button>
</form>
${logout}
</div>`;

const views = {
  "sign-in": login,
  denied: "<h1>Access denied</h1>" + logout,
  documents: guide,
  published: "<h1>Publication recorded</h1>" + logout,
};

export function page(workspace, { message, view = "documents", receipt } = {}) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Documents</title><style>${styles}</style></head>
<body>
<header><a class="brand" href="/">Documents</a><a id="documents-link" href="/documents">Open workspace</a></header>
<main><article>
<p class="workspace">Workspace ${workspace}</p>
${message ? `<p id="status" role="status">${message}</p>` : ""}
${receipt ? `<output id="publish-receipt">${receipt}</output>` : ""}
${views[view]}
</article></main>
</body></html>`;
}

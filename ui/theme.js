// Applies the stored theme before first paint.
//
// Loaded as a file rather than written inline so the Content-Security-Policy for
// these pages needs no allowance for inline script. An inline `<script>` would
// force either `unsafe-inline` — which readmits the injected-script class of
// attack the policy exists to stop — or a hash that silently breaks the page the
// next time someone edits one character of it.
//
// Must stay a blocking script in `<head>`: applied any later, the page paints in
// the default theme first and a dark-theme reader gets a white flash.
document.documentElement.setAttribute("data-theme", localStorage.getItem("hm_theme") || "dark")

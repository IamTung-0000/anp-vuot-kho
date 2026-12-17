# My Site

A static website hosted on **GitHub Pages**, deployed automatically by GitHub Actions on every push to `main`.

## Edit the site
- `index.html` – content
- `style.css` – look and colors
- `script.js` – small scripts

## Preview locally
```bash
python3 -m http.server 8000
```
Then open http://localhost:8000.

## Publish
1. Push this repo to GitHub.
2. In the repo: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Every push to `main` redeploys. Your site lives at `https://<username>.github.io/<repo>/`.

Tip: name the repo `<username>.github.io` to get the site at `https://<username>.github.io/`.

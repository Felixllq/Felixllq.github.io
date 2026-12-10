# Felix's Notes

A personal learning blog built with Hugo, Blowfish, and GitHub Pages.

Live site: <https://felixllq.github.io/>

## Requirements

- Git
- Hugo 0.171.1 or a compatible version (Blowfish requires Hugo 0.162.0 or later)

Blowfish is managed as a Git submodule. No Node.js or Ruby installation is required. After cloning the repository again, initialize the theme with:

```bash
git submodule update --init --recursive
```

## Local preview

```bash
hugo server -D
```

Open the address printed in the terminal, normally <http://localhost:1313>.

## Writing a new note

```bash
hugo new content posts/my-note.md
```

Edit `content/posts/my-note.md` and change `draft: true` to `draft: false`. Drafts are excluded from production builds.

Use **Search** in the header or press **Ctrl+K** / **Cmd+K** to search all published notes.

## Publishing

Commit and push the changes to the `main` branch:

```bash
git add .
git commit -m "Add a new note"
git push
```

GitHub Actions builds and deploys the site automatically. For the first deployment, select **GitHub Actions** under **Settings → Pages → Source** in the GitHub repository.

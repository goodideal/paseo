# Releasing Gitea Workflow

## Pre-Release Checklist

1. Ensure working tree is clean on `main` and `package.json` `version` matches the target release (`X.Y.Z` or `X.Y.Z-rc.N`).
2. Verify all checks pass locally:
   ```bash
   npm ci --ignore-scripts
   npm run typecheck
   npm test
   npm run lint
   npm run format:check
   npm run pack:check
   ```

## Tag & Publish

Push the explicit tag alongside `main` (never use `git push --tags`):

```bash
git tag -a v0.10.1 -m "Release v0.10.1"
git push origin main v0.10.1
```

GitHub Actions (`.github/workflows/release.yml`) validates that the pushed tag matches `package.json` `version`, re-runs all verification gates, packs the `.tgz` archive with `npm pack --ignore-scripts`, and publishes the GitHub Release.

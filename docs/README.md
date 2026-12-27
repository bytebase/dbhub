# DBHub Documentation

See the [branding guide](../BRANDING.md) for the Aurora Bloom logo variants, the Zinc interface palette, and the asset update workflow.

Install the [Mintlify CLI](https://www.npmjs.com/package/mint) to preview documentation locally:

```bash
npm i -g mint
```

Run the following command at the root of your documentation (where `docs.json` is located):

```bash
cd docs
mint dev
```

## Database support

Maintain the connector list, tested versions, and connection examples in
[Supported Databases](docs/supported-databases.mdx). Link to that page from
other guides and keep feature-specific limitations in the relevant guide.

The landing page and introduction share the [connectivity diagram](snippets/connectivity.mdx).
The repository README uses separate [light](images/connectivity-light.svg) and
[dark](images/connectivity-dark.svg) images.

## Site search

Mintlify search is limited to `/docs/`. Add `searchable: false` to the frontmatter
of every marketing page and blog post, including new sections outside `docs/docs/`.
Keep `searchable: true` on the hidden Blog group in `docs.json` so posts stay in
the sitemap and remain eligible for external indexing. Run `pnpm check:docs-search`
from the repository root to check the same rule as CI.

## Featured blog post

The landing-page pill links to the newest post with `featured: true`, sorted by
its `date` in `YYYY-MM-DD` format. Omit `featured` or set it to `false` for other
posts. Older featured posts can stay marked; the newest date wins. If no posts
are featured, the pill is hidden.

```yaml
title: "DBHub 2.0.0"
searchable: false
date: "2026-11-21"
featured: true
```

After changing blog frontmatter, run `pnpm sync:featured-blog` from the repository
root and commit the generated `docs/snippets/featured-blog.jsx` with the post.
CI checks that the snippet matches the frontmatter. The link is rendered as
static HTML, with no browser requests to discover posts.

## Monthly npm downloads

On the 22nd of each month, [Update npm download comparison](../.github/workflows/update-npm-downloads.yml)
opens or refreshes a pull request for the landing page, the introduction and the root README. The npm Downloads API
reports totals for the 30 days ending on the 20th, inclusive, matching the blog's monthly snapshots.
The extra day allows npm to publish the final counts. Review the totals linked on the landing page before merging.

To refresh locally, run `node scripts/sync-npm-downloads.mjs` from the repository root.
Before the 22nd UTC it uses the previous month's window. The script updates the landing page's
`<Comparison />` props, the text alternatives in the README and the introduction, and the light and
dark charts in `docs/images/comparison-*.svg` that both show. The token chart uses the saved
`benchmarks/token-definitions/results.json` counts. The updater never runs the benchmark.
Run `node --test scripts/sync-npm-downloads.test.mjs` to test without network access.

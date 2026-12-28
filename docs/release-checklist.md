# Lista de verificação — 0.5.0

Prepara a `v0.5.0`. O workflow `.github/workflows/release.yml` publica no npm com
provenance quando aparece uma etiqueta `v*`. Criar a etiqueta é um passo humano,
depois do merge, e não faz parte do pull request que introduz esta lista.

O que entra está no [`CHANGELOG.md`](../CHANGELOG.md). Se a etiqueta sair noutro dia
que não 2026-12-28, atualiza lá a data antes de etiquetar.

## Neste pull request

- [ ] `package.json` e a raiz de `package-lock.json` dizem `0.5.0`.
- [ ] `npm test` e `npm run verify:package` passam: o tarball arranca por stdio e
      expõe as 28 ferramentas.

## Antes da etiqueta

- [ ] As ferramentas novas ou alteradas correram numa org real com este código
      ([`docs/smoke-test.md`](smoke-test.md)), a partir do `dist/server.js` ou do `.mcpb`
      deste build. O `npx` corre a última versão publicada, não esta.

## Publicar

- [ ] No GitHub, criar uma release com a etiqueta `v0.5.0` no commit mergeado. O
      workflow Release publica com trusted publishing, sem `NPM_TOKEN`. Não publiques à
      mão em paralelo.
- [ ] Confirmar a versão e a proveniência no npm.

## Depois

- [ ] `npm run sync` no dvops-docs a partir do commit etiquetado, para as 28
      ferramentas e o changelog.

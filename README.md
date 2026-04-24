# FlashMed — Deploy no Railway

## Variáveis de ambiente necessárias no Railway:

```
JWT_SECRET=uma-chave-secreta-longa-e-aleatoria-aqui
ADMIN_EMAIL=tmaranhaoneto@gmail.com
ANTHROPIC_API_KEY=sk-ant-...        (opcional — para importar PDF com IA)
STRIPE_SECRET_KEY=sk_test_...       (opcional — para pagamentos)
```

## Deploy passo a passo:

1. Crie uma conta em https://railway.app
2. Clique em "New Project" → "Deploy from GitHub repo"
3. Conecte seu GitHub e suba este projeto
4. Em "Variables", adicione as variáveis acima
5. Railway detecta automaticamente o Node.js e faz o deploy
6. Acesse a URL gerada (ex: flashmed-production.up.railway.app)

## Estrutura:
- `server.js` — backend Express + SQLite
- `dashboard.html` — frontend completo (single file)
- `index.html` — página de login

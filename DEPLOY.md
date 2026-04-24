# FlashMed — Guia de Deploy
## Como colocar seu site no ar (gratuito ou com custo mínimo)

---

## OPÇÃO A — Railway (recomendado, mais simples)
**Custo: ~$5/mês após período gratuito**

1. Crie conta em https://railway.app
2. Clique em "New Project" → "Deploy from GitHub repo"
3. Faça upload do projeto no GitHub (github.com → New Repository)
4. No Railway, vá em "Variables" e adicione todas as variáveis do .env
5. Railway detecta o package.json automaticamente e faz o deploy
6. Em "Settings" → "Domains", gere um domínio gratuito (ex: flashmed.up.railway.app)
7. Atualize APP_URL no .env com esse domínio

---

## OPÇÃO B — Render.com (gratuito para começar)
**Custo: Gratuito (pode dormir após inatividade)**

1. Crie conta em https://render.com
2. "New Web Service" → conecte ao GitHub
3. Build Command: `npm install`
4. Start Command: `node server.js`
5. Adicione as variáveis de ambiente em "Environment"
6. Deploy!

---

## OPÇÃO C — VPS (mais controle, ~$20/mês)
**DigitalOcean, Linode, ou Hostinger VPS**

```bash
# Na sua VPS (Ubuntu):
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo npm install -g pm2

# Faça upload dos arquivos via SFTP ou Git
cd /var/www/flashmed
npm install
cp .env.example .env
nano .env  # preencha as variáveis

# Inicie com PM2 (reinicia automaticamente)
pm2 start server.js --name flashmed
pm2 save
pm2 startup

# Nginx como proxy reverso (opcional, para usar porta 80)
sudo apt install nginx
# Configure /etc/nginx/sites-available/flashmed
```

---

## CONFIGURANDO O STRIPE

1. Crie conta em https://stripe.com
2. No dashboard, vá em "Produtos" → crie os produtos:
   - "Assinatura Mensal" → R$49/mês (recorrente)
   - "Plano Intensivo" → R$199 (pagamento único)
   - "MBA — Compra Avulsa" → R$29 (pagamento único)
   - Repita para outros decks
3. Copie o "ID do Preço" (price_xxx) de cada produto para o .env
4. Em "Desenvolvedores" → "Chaves de API" → copie a chave secreta
5. Em "Desenvolvedores" → "Webhooks" → adicione endpoint:
   https://seusite.com/webhook
   Eventos: checkout.session.completed, customer.subscription.deleted
6. Copie o "Signing secret" do webhook para o .env

---

## DOMÍNIO PERSONALIZADO (opcional, ~R$50/ano)

1. Compre um domínio em Registro.br, GoDaddy ou Namecheap
   Sugestão: flashmedneurologia.com.br
2. Aponte o DNS para o IP da sua hospedagem
3. Configure SSL gratuito com Let's Encrypt (certbot)

---

## ESTRUTURA DE ARQUIVOS

```
flashmed/
├── index.html        ← Landing page + login
├── dashboard.html    ← App do usuário
├── server.js         ← Backend Node.js
├── package.json      ← Dependências
├── .env              ← Variáveis de ambiente (NUNCA comite no Git!)
└── flashmed.db       ← Banco de dados SQLite (criado automaticamente)
```

---

## ADICIONANDO NOVOS DECKS

1. No dashboard.html, adicione ao array DECKS:
```javascript
{
  id:'novo-tema',
  title:'Nome do Tema',
  chapter:'Cap. XXX',
  tag:'Especialidade',
  locked: false,  // true = premium
  cards:[
    {cat:'Categoria', q:'Pergunta', a:'Resposta em HTML'},
    // ...
  ]
}
```

2. No server.js, adicione o preço Stripe no mapa:
```javascript
const priceMap = {
  'novo-tema': process.env.STRIPE_PRICE_NOVO_TEMA,
  // ...
};
```

3. No .env, adicione:
```
STRIPE_PRICE_NOVO_TEMA=price_xxx
```

---

## PRÓXIMOS PASSOS SUGERIDOS

- [ ] Configurar domínio personalizado
- [ ] Ativar modo produção no Stripe (sair do modo teste)
- [ ] Criar política de privacidade e termos de uso
- [ ] Configurar Google Analytics
- [ ] Adicionar recuperação de senha por e-mail (Resend.com é gratuito)
- [ ] Criar página de administração para ver usuários e receita

---

## SUPORTE

Se tiver dúvidas técnicas, peça ajuda ao Claude com:
"Preciso de ajuda para hospedar o FlashMed no Railway"
e cole as mensagens de erro que aparecerem.

# MailFlow — Plataforma de Email Marketing

> Sistema completo de email marketing com disparo em massa, gerenciamento de contatos, automação e métricas.

---

## 🗂️ Estrutura do Projeto

```
email-marketing-system/
├── index.html              ← Frontend React (SPA standalone — abre no browser)
├── backend/
│   ├── server.js           ← API Node.js/Express
│   ├── package.json
│   ├── .env.example        ← Copie para .env e preencha
│   └── uploads/            ← Criada automaticamente
└── README.md
```

---

## 🚀 Como executar

### Pré-requisitos

| Tecnologia | Versão mínima |
|------------|---------------|
| Node.js    | 18+           |
| MySQL      | 8.0+          |
| Redis      | 6+            |
| npm        | 9+            |

---

### 1. Banco de dados

```sql
-- No MySQL, crie o banco:
CREATE DATABASE mailflow CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

As tabelas são criadas **automaticamente** quando o servidor inicia.

---

### 2. Backend

```bash
# Entre na pasta do backend
cd backend

# Instale as dependências
npm install

# Configure as variáveis de ambiente
cp .env.example .env
# Edite o arquivo .env com suas credenciais

# Inicie o servidor (produção)
npm start

# Ou em modo desenvolvimento (hot-reload)
npm run dev
```

A API estará disponível em: `http://localhost:4000`

---

### 3. Frontend

O frontend é um **arquivo HTML único** que roda direto no navegador, sem necessidade de build.

```bash
# Abra o index.html no browser
open index.html         # macOS
start index.html        # Windows
xdg-open index.html     # Linux
```

Para conectar ao backend real, edite a constante `API_BASE` no `index.html`:
```js
const API_BASE = 'http://localhost:4000/api';
```

---

## 📡 API REST — Endpoints

### Autenticação
| Método | Rota | Descrição |
|--------|------|-----------|
| POST | `/api/auth/register` | Cadastrar usuário |
| POST | `/api/auth/login` | Login (retorna JWT) |

### Contatos
| Método | Rota | Descrição |
|--------|------|-----------|
| GET | `/api/contacts` | Listar (suporta `?search=&tag=&status=&page=&limit=`) |
| POST | `/api/contacts` | Criar contato |
| PUT | `/api/contacts/:id` | Atualizar contato |
| DELETE | `/api/contacts/:id` | Deletar contato |
| POST | `/api/contacts/import` | Importar CSV (multipart) |
| GET | `/api/contacts/export` | Exportar CSV |

### Templates
| Método | Rota | Descrição |
|--------|------|-----------|
| GET | `/api/templates` | Listar templates |
| POST | `/api/templates` | Criar template |
| PUT | `/api/templates/:id` | Atualizar |
| DELETE | `/api/templates/:id` | Deletar |

### Campanhas
| Método | Rota | Descrição |
|--------|------|-----------|
| GET | `/api/campaigns` | Listar campanhas |
| POST | `/api/campaigns` | Criar campanha |
| PUT | `/api/campaigns/:id` | Atualizar campanha |
| DELETE | `/api/campaigns/:id` | Deletar campanha |
| POST | `/api/campaigns/:id/send` | **Disparar campanha em massa** |

### Relatórios
| Método | Rota | Descrição |
|--------|------|-----------|
| GET | `/api/reports/summary` | Resumo geral de métricas |
| GET | `/api/reports/campaigns` | Métricas por campanha |
| GET | `/api/reports/export/csv` | Exportar relatório CSV |

### Configurações
| Método | Rota | Descrição |
|--------|------|-----------|
| PUT | `/api/settings/smtp` | Configurar SMTP |
| POST | `/api/settings/smtp/test` | Testar conexão SMTP |

### Tracking (público)
| Método | Rota | Descrição |
|--------|------|-----------|
| GET | `/track/open/:messageId` | Pixel de abertura (1x1 GIF) |
| GET | `/track/click/:messageId?url=` | Rastrear clique |
| GET | `/unsubscribe/:messageId` | Página de descadastro |

---

## 🗄️ Banco de Dados — Estrutura

```
users            → contas da plataforma (SMTP, plano, configurações)
contacts         → base de contatos com tags e status
templates        → modelos de email reutilizáveis
campaigns        → campanhas (assunto, HTML, status, métricas)
emails_sent      → registro de cada email disparado
email_events     → eventos: abertura, clique, bounce, descadastro
api_keys         → chaves de API para integração externa
```

---

## 🔐 Segurança implementada

- **JWT** com expiração de 7 dias
- **bcrypt** com salt rounds 12 para senhas
- **Helmet.js** — headers de segurança HTTP
- **Rate limiting** global (200 req/15min) e específico para envio (1000 emails/hora)
- **Validação de email** em todos os pontos de entrada
- **SQL injection** prevenido via prepared statements (mysql2)
- **Tamanho de arquivo** limitado (5MB para uploads)
- **CORS** configurável por variável de ambiente
- **Tipo de arquivo** validado no upload (CSV, imagens, PDF)

---

## ⚙️ Sistema de Filas

O sistema usa **Bull + Redis** para processamento assíncrono:

- Envio em **lotes de 10 emails simultâneos**
- **Delay de 100ms** entre cada email (evita bloqueio SMTP)
- **3 tentativas** automáticas em caso de falha (backoff exponencial)
- **Agendamento**: cron interno verifica campanhas agendadas a cada minuto
- Monitoramento via Bull Board (adicione `@bull-board/express` se necessário)

---

## 🌐 Campos dinâmicos nos emails

Use nos assuntos e no corpo HTML:

| Campo | Substituído por |
|-------|-----------------|
| `{{nome}}` | Primeiro nome do contato |
| `{{sobrenome}}` | Sobrenome do contato |
| `{{email}}` | Email do contato |

---

## 📦 Formato de importação CSV

```csv
nome,sobrenome,email,telefone,tags
Ana,Lima,ana@empresa.com,(11)99000-0000,"cliente;vip"
Bruno,Costa,bruno@corp.com,(21)98000-0000,"lead"
```

---

## 🔗 Webhooks

Configure a URL do webhook nas configurações. O sistema enviará um POST para:

```json
{
  "event": "email_aberto",
  "data": {
    "messageId": "<...>",
    "contactId": 42,
    "campaignId": 7
  },
  "timestamp": "2025-04-05T12:00:00.000Z"
}
```

**Eventos disponíveis:** `email_aberto`, `clique`, `descadastro`, `bounce`

---

## 🧱 Tecnologias utilizadas

### Backend
- **Node.js 18+** + **Express 4**
- **MySQL 8** (via mysql2 com pool de conexões)
- **Bull** — sistema de filas (Redis)
- **Nodemailer** — envio SMTP
- **JWT** + **bcryptjs** — autenticação
- **Helmet** + **express-rate-limit** — segurança
- **Multer** + **csvtojson** — upload e importação

### Frontend
- **React 18** (CDN, sem build)
- **Chart.js 4** — gráficos
- **CSS Variables** — tema dark mode nativo
- **DM Sans** + **DM Mono** — tipografia

---

## 📊 Métricas monitoradas

| Métrica | Fórmula |
|---------|---------|
| Taxa de entrega | Enviados com sucesso / Total disparados |
| Taxa de abertura | Emails abertos / Enviados |
| CTR (clique) | Cliques / Emails abertos |
| Taxa de descadastro | Descadastros / Enviados |

---

## 📞 Suporte

Para dúvidas, abra uma issue ou consulte a documentação da API via `GET /api/health`.

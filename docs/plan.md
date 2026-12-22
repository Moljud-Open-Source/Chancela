# Chancela — plano

> **Nota (dezembro de 2025):** o esquema global e as permissões por prop descritos nas seções 3.4 e 3.5 foram substituídos. Hoje cada app define o **próprio esquema** pela API (`PUT /api/v1/schema`) e só enxerga as próprias props; todo app vê se a pessoa é administradora (`admin`) ou root (`root`) do Chancela; escrever props é um poder do app ("write"), desligado por padrão. A documentação atual está em `docs/api.md` e `docs/panel.md`.
>
> Este arquivo é o plano do projeto, não a implementação. Foi escrito a partir de uma entrevista com o autor. As seções "Decisões" vêm do autor; "Escolhas do plano" são propostas minhas que ele ainda pode mudar; "Riscos" são os pontos em que algo pode dar errado.

## 1. O que é

O Chancela é um **hub de usuários de uma organização**: um cadastro central de pessoas (identificadas pelo e-mail), cada uma com um conjunto de **props** (um JSON com formato definido pela administração). Os outros sistemas da organização consultam e, quando autorizados, alteram esses props por uma **API**, cada um com sua própria credencial e suas próprias permissões por chave.

É um template white-label, como o [Gatefold](https://github.com/moljud-archived/Gatefold): cada organização cria o seu repositório a partir dele, troca a marca e publica. É construído sobre o Redoma (funciona em Cloudflare Workers e em Linux; essa parte é do Redoma e fica fora deste plano).

O Chancela é um diretório e, desde a segunda versão, também **faz login para os outros apps** (seção 3.9): quem entrou aqui está dentro deles também. Um app que prefira o próprio login continua podendo só perguntar "quais são os props deste e-mail?".

## 2. Decisões (da entrevista)

| Tema | Decisão |
|---|---|
| Público | Template aberto: qualquer organização pode criar a sua instalação. |
| Marca | Pasta `sites/label/`, igual ao Gatefold (logo, nome, cores). |
| Publicação | Repositório conectado a um Worker da Cloudflare pelo Git; credenciais definidas no painel da Cloudflare. |
| Login no painel | Só Google por enquanto. `CHANCELA_INTERNAL_AUTH_TYPE` deve valer `google`. |
| Root | O e-mail em `CHANCELA_FIRST_ROOT_EMAIL` entra sem estar cadastrado, é administrador e não pode ser apagado, desativado nem rebaixado. É marcado como "autorizado pelo ambiente"; se a variável mudar, o root antigo perde todas as permissões. |
| Administradores | Mesmos poderes do root (usuários, outros administradores, esquema, credenciais de apps). |
| Criar usuário | O administrador informa e-mail, se é administrador, e os props. |
| Usuário comum | Ao entrar vê apenas o próprio perfil, sem editar. |
| Props | JSON com esquema definido pela administração (chaves, tipos, valores permitidos). |
| Esquema | Editado na interface gráfica, guardado no banco. |
| Mudança de esquema | Recusada enquanto algum usuário ficaria inválido. |
| Apps | Uma credencial por app. Para cada prop, o administrador diz se o app pode ler e se pode escrever (ex.: ler `role`, escrever `backoffice.usertype`). Tudo configurado na tela do app. |
| Poder do app | O administrador customiza por app. Criar usuários e remover usuários são permitidos quando autorizados, e vêm desmarcados por padrão. |
| Identificador | O e-mail é o id do usuário. O app que tem o e-mail consulta e recebe só as chaves a que tem direito. |
| Remoção | Desativar (reversível, mantém props) e apagar (definitivo, com confirmação) são ações separadas. |
| Auditoria | Na primeira versão. |
| Idioma | A interface funciona em português, inglês e espanhol. Código em inglês; este plano em português. |

## 3. Como funciona

### 3.1 Instalação (o administrador da organização)

1. Cria um repositório a partir do template Chancela (privado).
2. Edita `sites/label/`: `label.json` (nome, frase, logo, favicon, rodapé), `theme.css` (cores), `logo.svg`, `favicon.svg`.
3. No Google Cloud, cria um cliente OAuth "Web" e registra a URL de retorno `https://<endereço>/auth/google/callback`.
4. Na Cloudflare, cria o Worker conectado ao repositório.
5. Em *Settings → Variables and Secrets*, cria as quatro, todas do tipo **Secret**:

| Nome | Valor |
|---|---|
| `CHANCELA_INTERNAL_AUTH_TYPE` | `google` (qualquer outro valor é erro de configuração) |
| `CHANCELA_GOOGLE_CLIENT_ID` | do cliente OAuth |
| `CHANCELA_GOOGLE_CLIENT_SECRET` | do cliente OAuth |
| `CHANCELA_FIRST_ROOT_EMAIL` | e-mail Google do primeiro administrador |

6. Abre o endereço, entra com o Google usando o e-mail root, e começa a cadastrar.

Duas delas não são segredos de verdade (tipo e e-mail), mas o Redoma só oferece `secrets.get`, então as quatro são lidas pelo mesmo caminho. Enquanto alguma faltar, a página de login mostra um erro de configuração claro (sem revelar valores).

### 3.2 Login no painel (Google)

- `GET /auth/google/start` → redireciona ao Google (fluxo *authorization code* com `state`, `nonce` e PKCE, guardados em cookie curto).
- `GET /auth/google/callback` → troca o código por um `id_token` em `oauth2.googleapis.com/token` (via `deps.http`), confere `aud`, `iss`, `exp`, `nonce` e exige `email_verified: true`.
- O e-mail (em minúsculas) precisa ser o root ou um usuário **ativo** do cadastro. Caso contrário: "sem acesso", e a tentativa vai para a auditoria.
- Sessão: token aleatório em cookie `__Host-` (`HttpOnly`, `Secure`, `SameSite=Lax`); o banco guarda só o hash. Validade de 12 horas. **Não exige um quinto segredo** de assinatura.
- A cada requisição o usuário é reconferido no banco: desativar ou rebaixar alguém vale na hora.

### 3.3 Painel do administrador (`/admin/`)

- **Users**: listar, buscar, criar (e-mail + administrador? + props em formulário gerado pelo esquema), editar props, promover/rebaixar, desativar/reativar, apagar.
- **Schema**: as chaves dos props. Cada chave tem nome, tipo, obrigatória?, valor padrão, descrição e "visível ao próprio usuário?".
- **Apps**: criar app, gerar/rotacionar/revogar credencial, tabela de permissão por chave, e quatro poderes extras que o administrador marca por app (todos **desmarcados por padrão**): listar usuários, criar usuários, desativar usuários, remover usuários.
- **Audit log**: somente leitura, com filtro.

Usuário comum: `/me`, com e-mail e os props marcados como visíveis, sem edição.

### 3.4 Esquema dos props

Tipos da primeira versão: `string` (com lista opcional de valores permitidos e tamanho máximo), `integer`, `number`, `boolean`, `string[]`. Chaves fora do esquema são recusadas. Limite de 64.000 caracteres por usuário.

Exemplo do que o administrador define: `role` — string, obrigatória, valores `["user", "administrator"]`, padrão `"user"`.

Regras de mudança (o painel mostra antes quem seria afetado):
- **Nova chave obrigatória** exige valor padrão, gravado em todos os usuários na mesma transação.
- **Mudar tipo ou restringir valores** só passa se todos os valores existentes já couberem.
- **Remover chave** apaga o valor de todos os usuários e as permissões dos apps sobre ela; pede confirmação com a contagem.

### 3.5 Permissões de cada app, prop por prop

Este é o centro do Chancela. Para **cada app** e **cada prop do esquema**, o administrador marca duas caixas independentes: **ler** e **escrever**. Nada vem marcado. O que não está marcado não existe para o app: não aparece nas respostas e qualquer tentativa de escrita é recusada.

Exemplo, para um app chamado `backoffice`:

| Prop | Ler | Escrever |
|---|---|---|
| `role` | ✔ | |
| `backoffice.usertype` | ✔ | ✔ |
| `billing.plan` | | |

Com isso o `backoffice` enxerga `role` mas não consegue mudá-lo, lê e altera `backoffice.usertype`, e nem sabe que `billing.plan` existe.

Nomes de props podem ter ponto (`backoffice.usertype`). O ponto é só parte do nome, uma convenção para agrupar as props de cada sistema; não cria objetos aninhados. A tela de permissões agrupa as props pelo prefixo para facilitar a leitura.

Uma escrita continua passando pelo esquema: mesmo com a caixa marcada, o app só grava valores do tipo e da lista permitidos para aquela prop.

### 3.6 API para os apps (`/api/v1/`, `Authorization: Bearer <credencial>`)

| Rota | Faz | Exige |
|---|---|---|
| `GET /api/v1/users/:email` | `{ email, active, props }` só com as chaves que o app pode ler; 404 se não existe | credencial válida |
| `PATCH /api/v1/users/:email` | Altera as chaves enviadas; valida pelo esquema; tudo ou nada; 403 dizendo qual chave não é permitida | escrita nas chaves |
| `GET /api/v1/users` | Lista paginada | permissão "listar" |
| `POST /api/v1/users` | Cria usuário comum (nunca administrador) | permissão "criar" |
| `POST /api/v1/users/:email/deactivate` | Desativa (reversível) | permissão "desativar" |
| `DELETE /api/v1/users/:email` | Remove de vez | permissão "remover" |

Ao criar, o app só pode preencher as chaves em que tem escrita; as demais recebem o valor padrão do esquema (se uma chave obrigatória sem padrão ficar de fora, a criação é recusada). Apps nunca criam, rebaixam, desativam nem removem administradores ou o root, e nunca enxergam quem é administrador do Chancela. Usuário desativado responde `active: false` e sem props, para o app bloquear.

Credencial: `chk_…` aleatória e longa, mostrada **uma única vez**; o banco guarda só o hash (SHA-256) e um prefixo para identificá-la na tela. Chaves erradas repetidas a partir do mesmo endereço são freadas.

### 3.7 Auditoria

Registra quem (administrador, app ou sistema), o quê, sobre quem, quando e de onde: logins aceitos e recusados, criação/edição/desativação/remoção de usuários, cada chave de props alterada (inclusive por apps), mudanças de esquema, credenciais criadas/rotacionadas/revogadas. Não pode ser editada nem apagada pelo painel e nunca guarda segredo, credencial ou token.

### 3.8 Idiomas

Todas as telas (login, "sem acesso", painel do administrador, perfil, erros) existem em **português, inglês e espanhol**.

- **Qual idioma aparece:** o que a pessoa escolheu no seletor de idioma (lembrado em um cookie); se ainda não escolheu, o idioma do navegador; se o navegador pedir outro idioma, o padrão da instalação, definido em `label.json` (`"defaultLanguage"`, inglês se ausente).
- **Onde ficam os textos:** um arquivo por idioma em `sandbox/i18n/` (`en.ts`, `pt.ts`, `es.ts`), com as mesmas chaves. Nenhum texto visível fica solto no código das páginas.
- **Marca:** a frase e o rodapé de `label.json` aceitam um texto único ou um texto por idioma (`{ "pt": "…", "en": "…", "es": "…" }`).
- **API dos apps:** não é traduzida. Os erros trazem um código fixo em inglês (ex.: `prop_not_writable`), que é o que o app deve conferir, mais uma mensagem em inglês para quem estiver depurando.
- **Auditoria:** guarda códigos de ação, não frases; a tela traduz na hora de mostrar, então o mesmo registro é lido nos três idiomas.
- **O que não é traduzido:** o que o administrador digita (nomes e descrições das props, nomes dos apps) aparece como foi escrito.
- Datas e números seguem o formato do idioma escolhido.

### 3.9 Login para os outros apps

Quem entrou no Chancela está dentro dos outros apps também, e sair do Chancela tira a pessoa deles. A parte difícil fica no Chancela; o backend do app faz **uma chamada**, igual nos dois casos: `POST /api/v1/sessions/check` com o que tiver em mãos (`token`) e o endereço em que a pessoa está (`return_url`). A resposta é quem ela é (e-mail e os props que o app pode ler) ou a `login_url` para onde mandá-la.

- **Sites de cada app.** No painel, o administrador lista os sites do app (`https://app.example.org`). As pessoas só são devolvidas a esses.
- **Mesmo domínio pai.** Ao entrar, o navegador recebe o cookie `__Secure-chancela-public-session-token`, válido para a parte do endereço que o Chancela tem em comum com os apps cadastrados (no mínimo dois rótulos, o mais estreito possível; sem app em comum, não há cookie). O token dele é outro, não o do painel.
- **Outro domínio.** Cookie não atravessa domínios: o app manda a pessoa para a `login_url`, ela entra (ou já está dentro) e volta com um código de uso único (60 segundos, só daquele app) no endereço. O mesmo `sessions/check` troca o código por um token do app.
- **Tudo pendurado na sessão.** Os dois tokens só valem enquanto existir a sessão de onde saíram (`session_tokens` e `login_codes` apontam para `sessions`): sair, expirar, desativar ou apagar o usuário encerra tudo na hora, sem precisar avisar ninguém.
- **Limite conhecido.** Para ser simples, o app não guarda nada entre mandar a pessoa e recebê-la; isso deixa alguém fazer outra pessoa entrar na conta errada (está no `SECURITY.md` e no `API.md`, com o jeito de fechar).

## 4. Escolhas do plano (propostas, revisáveis)

- **Um banco**, `chancela`, com as tabelas `users` (email PK, is_admin, authorized_by_environment, active, google_sub, datas), `user_props` (email, key, value em JSON — **uma linha por chave**), `schema_keys`, `apps`, `app_permissions` (app, key, can_read, can_write), `sessions`, `audit`, e, para o login dos outros apps, `app_origins`, `session_tokens` e `login_codes`.
- **Uma linha por chave de props**, e não um JSON único por usuário: dois apps escrevendo chaves diferentes ao mesmo tempo não apagam o trabalho um do outro.
- **Vínculo com a conta Google**: no primeiro login guarda-se o identificador da conta (`sub`); se depois o mesmo e-mail aparecer com outra conta, o login é recusado até um administrador liberar. Protege contra e-mail reaproveitado.
- **Ler e escrever são caixas independentes** por prop. Um app pode ter só escrita em uma prop (grava sem enxergar o valor atual); a resposta de uma escrita devolve apenas as props que ele pode ler.
- **Root é "autorizado pelo ambiente"**: no primeiro login, o e-mail da variável ganha uma linha em `users` com `authorized_by_environment = true`. Todo o poder dele vem daí, e só vale enquanto o e-mail da linha for igual ao da variável; ele nunca recebe `is_admin` gravado no banco. Se a variável mudar, o root antigo deixa de estar autorizado e **perde todas as permissões**: não administra e não entra mais. A linha continua na lista, marcada como "não mais autorizada pelo ambiente", e a mudança vai para a auditoria. Um administrador pode então apagá-la ou convertê-la em usuário normal (o que zera a marca e passa a tratá-la como qualquer cadastro). O novo e-mail da variável vira root no seu primeiro login.
- **Proteção do painel**: `SameSite=Lax` + conferência de `Origin` + cabeçalho próprio nas chamadas que alteram dados; política de segurança de conteúdo restrita; nada de script de terceiros.
- **Limpeza**: um `cron` diário apaga sessões vencidas.
- **Código** em `sandbox/`, em módulos pequenos no estilo do Gatefold: `main.ts` (rotas), `config.ts` (segredos), `google.ts`, `sessions.ts`, `users.ts`, `schema.ts`, `apps.ts`, `api.ts`, `audit.ts`, `label.ts`, `pages.ts`/`html.ts`, `security.ts`, `throttle.ts`, `i18n.ts` e `i18n/` (textos), cada um com seu `*.test.ts`. O exemplo do encurtador de links é removido.
- Reaproveitar do Gatefold (mesmo autor, licença MIT), adaptando: `sandbox/label.ts`, `sandbox/html.ts`, `sandbox/security.ts`, `sandbox/throttle.ts`, `sandbox/audit.ts` e a pasta `sites/label/`.

## 5. Riscos e pontos de atenção

1. **`sites/label/` depende de uma capacidade que este repositório ainda não tem.** O Gatefold usa `deps/sites.ts`; a versão do Redoma aqui só tem seis capacidades, sem `sites`. É preciso rodar `npm run update` antes (decisão e ação do autor, nunca do agente). Se a atualização não trouxer `sites`, o plano B é `sandbox/public/label/`, com as páginas lendo `label.json` no navegador.
2. **`sites/` fica fora de `sandbox/`.** As regras do Redoma só deixam o agente escrever em `sandbox/`; criar `sites/label/` precisa de pedido explícito, e com o modo restrito ligado será bloqueado.
3. **Escrita em uma chave como `role` equivale a ser administrador** de todo app que confia nela. A tela de apps deve avisar ao conceder escrita, e a auditoria precisa mostrar toda escrita de app. Vale conceder o mínimo.
4. **O Chancela confia que o app verificou o e-mail.** Como o login é de cada app, um app que aceite e-mail não verificado entrega os props da pessoa errada. Isso precisa estar escrito na documentação da API, com destaque.
5. **Listar, criar e remover usuários ampliam muito o estrago de uma credencial vazada** (o cadastro inteiro exposto, contas falsas, ou o cadastro apagado). Por isso nascem desmarcados. "Remover" é o mais grave, porque não tem volta: um app com defeito ou uma credencial vazada pode apagar todos os usuários comuns e seus props. Proteções no plano: a tela avisa ao marcar, toda remoção vai para a auditoria com o app que a fez, administradores e root ficam fora do alcance, e há um limite de remoções por hora por app. Ainda assim, o Chancela não tem backup próprio: convém preferir "desativar" sempre que servir.
6. **E-mail root digitado errado ou conta Google perdida = ninguém entra.** A saída é corrigir a variável na Cloudflare; a documentação deve dizer isso. Atenção também ao trocar o root: o antigo perde tudo na hora, então, se ele deve continuar administrando, é preciso que outro administrador o converta em usuário normal e o promova. O contrário também vale: quem controla o painel da Cloudflare controla o Chancela.
7. **URL de retorno do Google** tem de bater exatamente com a registrada. Em servidor próprio atrás de proxy o endereço percebido pode ser outro; se isso aparecer, será preciso uma quinta variável com o endereço público.
8. **Esquema rígido pode travar a administração**: uma mudança recusada por causa de 300 usuários fora do formato precisa de uma forma de corrigir em lote, ou o administrador fica preso. A primeira versão cobre o caso comum (valor padrão); edição em lote fica anotada para depois.
9. **Apagar é definitivo e desativar guarda o e-mail para sempre.** A organização precisa decidir sua política (LGPD); a auditoria continua contendo o e-mail mesmo depois de apagar o usuário.
10. **Plano gratuito da Cloudflare**: 10 ms de CPU por requisição e 50 chamadas externas. O desenho cabe (uma chamada ao Google por login, hash simples), mas listas grandes precisam de paginação desde o início.
11. **Atualizações do template**: o Gatefold tem seu próprio mecanismo (`gatefold/update.ts`, `doctor.ts`) para as organizações receberem versões novas sem perder a marca. O Chancela vai precisar do equivalente; sem ele, cada organização fica presa na versão em que criou o repositório.
12. **Três idiomas triplicam o texto a manter.** Toda tela nova precisa das três traduções, e o esquecimento mais comum é uma chave faltando em um idioma. Um teste automático deve falhar quando os três arquivos não tiverem exatamente as mesmas chaves. As traduções para espanhol feitas por um agente precisam de revisão de alguém fluente antes de uma organização real usar.

## 6. Fora da primeira versão

- Outros tipos de login (`CHANCELA_INTERNAL_AUTH_TYPE` diferente de `google`).
- Login único completo no padrão OAuth2/OpenID Connect, e sair de tudo a partir de um app. (O login para os outros apps existe, mais simples: seção 3.9.)
- Usuário editando os próprios props.
- Outros idiomas além dos três; tradução das descrições das props.
- Objetos aninhados no esquema; edição em lote; importação/exportação de usuários (o esquema, este sim, se exporta e importa como JSON Schema).
- Mecanismo de atualização do template (item 11 acima).
- Avisos aos apps quando um usuário muda (webhooks).

## 7. Etapas de implementação

Cada etapa termina com `npm run test` passando.

0. **Preparação (autor):** `npm run update` para trazer `sites`; `npm run rename chancela`; criar o cliente OAuth no Google.
1. **Base:** remover o exemplo; `sites/label/` com marca neutra; `label.ts`, `html.ts`, `security.ts`; `config.ts` lendo as quatro variáveis com erros claros; `i18n.ts` com os três idiomas e o seletor, para que toda tela das etapas seguintes já nasça traduzida.
2. **Login:** fluxo Google, sessões, root, páginas de login e "sem acesso". Testes com o Google simulado (`deps/testing.ts`).
3. **Usuários:** tabelas, rotas `/api/admin/users`, tela Users, página `/me`.
4. **Esquema:** validação, regras de mudança, tela Schema, formulário de props gerado pelo esquema.
5. **Apps e API v1:** credenciais, permissões por chave, os quatro poderes por app, as seis rotas, freio contra tentativas.
6. **Auditoria:** registro em todas as ações acima e tela Audit log.
7. **Documentação:** README (instalação sem terminal, como no Gatefold), referência da API com o aviso do risco 4, `SECURITY.md`.

## 8. Como verificar no fim

- `npm run test`: login (aceito, e-mail fora do cadastro, e-mail não verificado, `state` errado), root não removível, root antigo sem acesso depois que a variável muda, validação e mudanças de esquema, permissões por chave (ler o que pode, 403 no resto), escritas simultâneas em chaves diferentes, credencial revogada, auditoria sem segredos, os três arquivos de idioma com as mesmas chaves, escolha do idioma (cookie, navegador, padrão).
- `npm run dev` com as quatro variáveis definidas pelo autor (`npm run secret set NOME`): entrar como root, criar esquema com `role`, criar usuário, criar app com leitura de `role`, consultar com `curl` e conferir o registro na auditoria.
- Publicado: repetir o roteiro no endereço do Worker.

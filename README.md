# Visor DVR

Visualizador simples para o DVR Intelbras (MHDX 1208-C e outros com firmware Dahua).
Funciona em Windows, macOS e Linux, sem plugin e sem Internet Explorer.

**App de celular** (Android e iPhone, Flutter): pasta [`mobile/`](mobile/README.md). Fala direto com o DVR, sem o computador ligado.

## O que faz

- **Grade ao vivo** no stream principal. Para PCs fracos há "Ao vivo: leve" (substream 352×240).
  Duplo clique amplia uma câmera e `Esc` volta.
- **Voltar no tempo**: clique na linha do tempo, use −10m/−1m/−10s/+10s/+1m/+10m ou digite em "Ir"
  (`23/11/2026 10:05:00` ou só `10:05:00` no dia exibido). As câmeras da grade tocam juntas.
- **Velocidade 1×, 2×, 4×, 8×, 16×** nas gravações. Em 16× aparecem só os quadros-chave (~1 por segundo de gravação).
- **Movimento**: os trechos com movimento ficam em vermelho na linha do tempo. "⟸ mov." / "mov. ⟹"
  (ou `[` / `]`) pulam para o movimento anterior ou o próximo, começando 3 s antes.
- **Zoom digital**: roda do mouse sobre a câmera aproxima até 8×, arrastar move a imagem, e o botão "1×" volta.
- **Foto**: o botão 📷 de cada câmera salva o quadro atual em JPG 1920×1080 (ao vivo ou da gravação).
- **Prévia**: ao passar o mouse na linha do tempo aparece a miniatura daquele horário.
- **Recorte**: arraste na linha do tempo (ou preencha Início/Fim, ou use "Usar atual"), marque as câmeras e escolha:
  - *arquivos separados*: um MP4 por câmera, *original* (H.265, rápido e sem perda) ou *compatível* (H.264);
  - *vídeo em grade*: um MP4 só (H.264, 1920×1080) com as câmeras lado a lado.
- **Câmeras da grade** (▦): escolha quais aparecem. Para mudar a ordem, arraste pelo nome da câmera.
- **HD**: mostra o tamanho do disco e quantos dias de gravação ele guarda. Com o HD cheio, o DVR apaga o mais antigo.
- **Ícone na barra do topo** (Linux com AppIndicator, Windows e Mac): fechar a janela só esconde o app e desconecta as
  câmeras (sem gastar CPU nem rede). Clique no ícone para voltar. "Sair" no menu do ícone fecha de vez.
- **Movimentos**: o botão "Movimentos" (ou `M`) lista os movimentos do dia exibido, por hora e com miniatura
  (trechos separados por menos de 1 min aparecem juntos). Um clique amplia a
  câmera e toca o trecho, começando 3 s antes (`Esc` volta para a grade).
- **Resumo do dia** (botão ao lado de "Movimentos", ou `R`): todos os movimentos do dia em miniaturas, agrupados por
  hora, com a contagem por câmera e um gráfico de movimentos por hora. Clique numa câmera para ver só ela, numa hora
  do gráfico para ir até ela, e numa miniatura para tocar o movimento. Com o resumo aberto, a grade fica pausada.
- **Timelapse** (botão ao lado de "Salvar recorte", ou "Timelapse do dia" no resumo): um vídeo curto (15 s a 2 min)
  feito de fotos tiradas ao longo do intervalo (até 7 dias), de tudo o que foi gravado ou só dos movimentos. Cada foto
  vem de um trecho de 2 s da gravação, então não precisa baixar o dia inteiro: 1 min de vídeo (1.800 fotos) leva uns
  9 min. Sai em MP4 H.264 1280×720 (em pé, se a câmera estiver girada) na pasta dos recortes.
- **Modo monitor** (botão da tela, na barra do topo, ou no menu do ícone): tela cheia só com as câmeras ao vivo e a
  tela sem apagar, para deixar numa TV ou no projetor. A câmera com movimento fica grande enquanto o movimento durar;
  opcionalmente alterna uma câmera grande a cada 10 s a 1 min. Duplo clique (ou as setas) fixa uma câmera grande.
  Mexer o mouse mostra as opções; `Esc` sai.
- **Mini janela** (⧉ na câmera, ou no menu do ícone): uma câmera ao vivo, sempre por cima dos outros programas.
- **Abrir ao iniciar o computador** (menu do ícone, no app instalado): abre escondido, só no ícone da barra.
- Ao **acordar** o computador, as câmeras reconectam na hora.
- **Acha o DVR sozinho quando o IP muda** (ex.: depois de uma queda da internet). O app guarda a identificação do DVR
  (o código que ele mostra sem senha e o número de série). A cada 20 s confere se o DVR continua no endereço salvo e,
  se não estiver, procura nas redes locais do computador (Wi-Fi e cabo, sem VPN nem Docker). A senha só é enviada a
  aparelhos que se identificam como DVR Dahua/Intelbras. Mesmo assim, o ideal é reservar um IP fixo para o DVR no roteador.
- **Avisos no computador** (com a foto da câmera), também com o app escondido no ícone da barra:
  movimento por câmera, a qualquer hora ou só num horário (ex.: 22:00 às 06:00), e câmera tampada ou sem sinal.
  Clicar no aviso abre a câmera naquele momento. As câmeras com movimento agora ganham o selo "MOVIMENTO" na grade.
- **Ajustes do DVR** (botão do escudo, na barra do topo):
  - *Câmeras*: brilho, contraste, cor e nitidez; desenhar a área onde o movimento conta; sensibilidade; detecção
    inteligente (pessoas/veículos); tampar partes da imagem (privacidade, até 4 áreas); segundos gravados antes do
    movimento; detectar câmera tampada e sem sinal.
  - *Gravação*: para cada câmera, nome, quando gravar (contínua + movimento, só contínua, só movimento ou
    desligada), resolução, quadros por segundo, taxa de bits (CBR/VBR) e codec, com a estimativa de quantos dias o
    HD passa a guardar.
  - *Avisos*: quais câmeras avisam, horário e intervalo mínimo entre avisos. Também configura o **e-mail do próprio
    DVR** (funciona com o computador desligado).
  - *HD*: espaço, estado e a leitura S.M.A.R.T que o DVR registra duas vezes por dia. O app confere a cada 6 h e
    avisa se aparecer problema.
  - *DVR*: relógio (acertar com o computador ou pela internet), nuvem Intelbras, usuários, trocar senha, rede
    (ver o IP e o MAC, fixar o IP com checagem de endereço livre), reinício automático, exportar a configuração
    inteira do DVR (arquivo `.backup`), versão do firmware e reiniciar.
    Dá para criar um **usuário só de visualização** e fazer o app usar ele: esse usuário vê ao vivo e gravações, mas
    não consegue mudar nada no DVR. Para mudar ajustes, o app pede a senha de administrador e guarda só na memória.
  - *Histórico*: toda alteração feita pelo app fica listada e pode ser **desfeita**. Antes de cada alteração, o app
    salva a configuração do DVR em `backups-dvr/` (na pasta de dados do app, sem senhas). Também mostra o registro do
    DVR por dia (logins, alterações, câmera tampada etc.).
- O app **lembra** a janela, a qualidade, a velocidade, a ordem das câmeras, a pasta e o último recorte.

Atalhos: `espaço` pausa, `←`/`→` ±10 s, `Shift+←`/`→` ±1 min, `[`/`]` movimento anterior/próximo, `M` lista de movimentos.
Na linha do tempo, a roda do mouse faz zoom e `Shift+roda` move para os lados.

## Marcação de movimento no DVR

O app só mostra movimentos que o DVR marca nas gravações. Para isso, a agenda de gravação de cada canal precisa ser
"contínua + movimento" (no DVR: Armazenamento → Agenda, marcar "Movimento" além de "Contínuo"; na API,
`Record[canal].TimeSection[dia][0]=3 00:00:00-23:59:59`). A gravação continua contínua. A diferença é que os trechos
com movimento ficam marcados, e só a partir do momento da mudança.

## Instalar

Pegue o instalador do seu sistema (ver "Gerar os instaladores"). Na primeira abertura, informe o IP, o usuário
e a senha do DVR (⚙). A senha fica cifrada no cofre do sistema (Keychain, DPAPI ou keyring).

- **Linux (Ubuntu)**: `.deb` (`sudo apt install ./visor-dvr_1.0.0_amd64.deb`), ou sem sudo, só para o seu usuário:
  `npx electron-builder --linux dir && bash scripts/install-linux-user.sh`. O script põe no menu, fixa na dock e
  liga a abertura ao entrar na sessão (`--uninstall` desfaz).
  No Ubuntu 23.10+ o AppArmor bloqueia o sandbox do Chromium para apps sem perfil, e o app fecha ao abrir. Sem perfil,
  o script usa `--no-sandbox`. Para manter o sandbox, crie o perfil e reinstale:
  ```sh
  printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile visor-dvr "%s" flags=(unconfined) {\n  userns,\n}\n' \
    "$HOME/.local/opt/visor-dvr/visor-dvr" | sudo tee /etc/apparmor.d/visor-dvr
  sudo apparmor_parser -r /etc/apparmor.d/visor-dvr && bash scripts/install-linux-user.sh
  ``` O AppImage pode não abrir no Ubuntu 24.04 por causa da
  restrição do AppArmor ao sandbox do Chromium.
- **Windows**: `Visor DVR Setup 1.0.0.exe`. Sem certificado pago, o SmartScreen avisa: "Mais informações → Executar assim mesmo".
- **macOS**: `.dmg`. Sem assinatura da Apple, a primeira abertura é bloqueada: Ajustes do Sistema → Privacidade e
  Segurança → "Abrir mesmo assim".

## Desenvolvimento

```sh
npm install
npm start
```

Teste de ponta a ponta contra o DVR real (Linux, sem abrir janela), com capturas em `/tmp/visor-smoke`:

```sh
export DVR_HOST=192.168.0.10 DVR_USER=admin DVR_PASS='...'
xvfb-run -a npx electron --no-sandbox scripts/smoke.js
```

## Gerar os instaladores

- **Linux**, nesta máquina: `npm run dist:linux` → `dist/*.AppImage` e `dist/*.deb`.
- **Windows e macOS**: precisam ser gerados no próprio sistema. O jeito simples é subir esta pasta para um repositório
  no GitHub e rodar o workflow `.github/workflows/build.yml` (Actions → Build → Run workflow, ou publicar uma tag `v1.0.0`).
  Ele gera os instaladores dos três sistemas (Mac Intel e Apple Silicon) e deixa para baixar em "Artifacts".

## Como funciona

- **Electron**: a interface (`src/renderer`) roda isolada, sem acesso ao Node. Ela pede tudo ao processo principal (`src/main`) por IPC.
- **API HTTP do DVR** (Digest): canais, relógio, HD, busca de gravações e movimentos (`mediaFileFind.cgi`) e
  download de trechos (`loadfile.cgi`).
- **Vídeo**: o ffmpeg embutido (`ffmpeg-static`) entrega MPEG-TS H.264 num servidor local (só `127.0.0.1`, com token).
  Quem toca é o `mpegts.js`.
  - Ao vivo: RTSP do DVR, stream principal H.265 convertido para H.264 (ou o substream, no modo leve).
  - Gravação: o trecho é baixado por HTTP e o ffmpeg toca no ritmo certo com `-readrate`. Abre em 1 a 2 s (o RTSP de
    reprodução do DVR levava 4 a 8 s). Como o DVR entrega o download até ~15× mais rápido que tempo real por câmera,
    também dá para acelerar.
- O DVR grava em 960×1080 ("1080N"), que é exibido em 16:9. O app, as fotos e os recortes já corrigem a proporção.

## Limitações conhecidas

- A gravação começa no quadro-chave até 1 s antes do horário pedido.
- As câmeras podem ficar até ~2 s fora de sincronia entre si (cada uma tem a sua conexão).
- Em 16× com 4 câmeras, o download soma ~80 Mbit/s, perto do limite do DVR. Se travar, use 8× ou amplie uma câmera.
- Sem áudio: o áudio está desligado em todos os canais do DVR (`AudioEnable=false`).
- Fora de casa: o app funciona com qualquer endereço do DVR. Para acessar de fora, use uma VPN (ex.: Tailscale num
  aparelho da rede de casa). Não abra as portas do DVR no roteador.
- A senha vai na URL RTSP do ao vivo passada ao ffmpeg. Outros usuários do mesmo computador podem vê-la na lista de processos.

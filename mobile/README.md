# Visor DVR para celular (Flutter)

App de Android e iPhone que fala **direto com o DVR** Intelbras/Dahua da rede de casa, sem computador ligado.
Por enquanto funciona no Wi-Fi de casa (acesso de fora fica para depois, com VPN tipo Tailscale).

## O que faz

- **Ao vivo** em grade (versão leve, pouca rede e bateria) e uma câmera ampliada em alta qualidade, com zoom de pinça.
  Deitado, a câmera ocupa a tela; toque para mostrar os controles.
- **Voltar no tempo**: linha do tempo do dia (toque vai para o horário, arraste anda, pinça dá zoom),
  −1m/−10s/+10s/+1m, dia anterior/próximo, velocidades 1×, 2×, 4×, 8× e 16×.
- **Movimentos**: marcados em vermelho na linha do tempo, pular para o anterior/próximo, lista com miniaturas.
- **Resumo do dia**: contagem por câmera, gráfico por hora e todas as miniaturas; um toque toca o movimento.
- **Foto** (galeria, álbum "Visor DVR") e **recorte** em MP4 (H.265 original, sem perda), com botão de compartilhar.
- **Giro** por câmera (câmera montada de lado), **ordem e câmeras da grade**, e **acha o DVR sozinho** quando o IP muda.
- A senha fica no cofre do aparelho (Keystore no Android, Keychain no iPhone).

## Como funciona (sem ffmpeg no celular)

- Ao vivo: RTSP direto no player (`media_kit`, que usa o mpv). No Android o vídeo vai do decodificador do aparelho
  direto para a tela (`mediacodec_embed`).
- Gravação: o player do celular não lê o formato do DVR (.dav). O app baixa a gravação por HTTP em pedaços
  (`lib/dvr/media_server.dart`), lê os quadros (`lib/dvr/dhav.dart`) e entrega ao player como MPEG-TS
  (`lib/dvr/ts.dart`) por um servidor local (só 127.0.0.1, com token). Em 8× e 16×, e em 4× na grade, só os quadros-chave.
- Recorte e fotos: os quadros do DVR viram MP4 no próprio celular (`lib/dvr/mp4.dart`); as miniaturas usam o
  decodificador do sistema sobre um MP4 de um quadro só (`lib/dvr/frames.dart`).

## Rodar

Precisa do Flutter (stable). Na pasta `mobile`:

```
flutter pub get
flutter run            # com o celular conectado (depuração USB) ou emulador
```

APK para instalar sem loja: `flutter build apk --release --split-per-abi` →
`build/app/outputs/flutter-apk/app-arm64-v8a-release.apk` (celulares atuais).

### iPhone (no Mac)

1. Instale o Xcode e o CocoaPods (`sudo gem install cocoapods` ou `brew install cocoapods`).
2. `flutter pub get`, depois `cd ios && pod install`.
3. Abra `ios/Runner.xcworkspace` no Xcode → Runner → Signing & Capabilities → escolha o seu Team
   (conta de desenvolvedor). Se o identificador `io.github.pabloteari.visorDvr` já estiver em uso, troque por outro seu.
4. Conecte o iPhone e rode (`flutter run --release` ou o botão Play do Xcode).
   Na primeira vez o iPhone pergunta sobre a **rede local**: precisa permitir, senão o app não acha o DVR.

## Testes (desenvolvimento)

- No computador, com uma gravação baixada do DVR: `dart run tool/remux.dart entrada.dav saida.mp4 [giro]`
  e `dart run tool/to_ts.dart entrada.dav saida.ts` (conferir com `ffprobe`).
- No emulador ou celular, teste automático com o DVR de verdade (não muda nada no DVR):
  `bash ../../analise/tools/teste_celular.sh` (fica fora do repositório; usa o `.env` com a senha só no APK de teste).
  Ele abre o ao vivo, a câmera ampliada, a gravação em 1×, 4× e 16×, a grade em 4×, pula para o próximo movimento,
  salva uma foto e um recorte e abre o resumo do dia.

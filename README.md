# AiMakeware Arduino Lab

Node.js와 Express로 Arduino Lab 웹 UI를 제공하는 서버입니다.

## 파일 구조

```text
server.js
package.json
README.md
public/
  arduino.html
  arduino-lab.js
```

## 실행

```powershell
npm.cmd install
npm.cmd start
```

브라우저에서 아래 주소를 엽니다.

```text
http://localhost:3000
```

`/`와 `/arduino`는 모두 Arduino Lab 화면을 엽니다.

## 포함 기능

- Arduino Lab 정적 페이지 제공
- Web Serial 기반 UNO 실시간 제어 UI
- `arduino-cli`를 통한 펌웨어 프로젝트 조회
- 펌웨어 컴파일, 업로드, 복구 API

Robot Arena 게임 화면과 Socket.IO 게임 로직은 제거했습니다.

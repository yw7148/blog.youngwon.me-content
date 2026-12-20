---
title: "[항해 플러스 백엔드] 대기열을 만들었다. 그런데 몇 명씩 들여보내야 할까?"
description: "항해 플러스 백엔드 과제로 대기열을 구현하며 동시 활성 인원, 한 번에 입장시키는 인원, k6 가상 사용자 수가 각각 서버 부하와 어떤 관계가 있는지 살펴봤다."
publishedAt: 2026-12-20
draft: false
tags:
  - Backend
  - System Design
  - Redis
  - Rate Limiting
  - k6
---

![대기열의 게이트를 통과한 사용자 한 명이 서버에 여러 요청을 보내는 모습](https://assets.youngwon.me/releases/blog-content/2d92d7333ad33cc659972d97458f493daa50d5710173f2c003c05e66052ffe71/images/concert-queue-admission-hero.png)

항해 플러스 백엔드 과정에서 팀 과제로 콘서트 예매 시스템을 구현했다. 요구사항 중 하나는 대기열을 두고 예매를 시작할 수 있는 인원을 조절하는 것이었다.

처음에는 줄을 세우는 일이 가장 어려울 줄 알았다. 어떤 자료구조에 대기 순서를 저장할까? 새로고침을 하면 내 순서를 어떻게 찾을까? 예매 도중 창을 닫아 버린 사람의 토큰은 언제 만료시킬까?

그런데 막상 줄을 세워 놓고 나니, 대기열 맨 앞에 있는 사람을 언제 들여보내야 할지 막막했다.

**한 번에 50명씩 들여보내면 될까?**

가만히 생각해 보니 내가 말한 50명부터가 모호했다. 안에서 예매하는 사람을 50명으로 유지하겠다는 걸까, 아니면 1초마다 50명씩 새로 들여보내겠다는 걸까?

## 1. 처음 정한 50명은 창구의 수였다

은행에 창구가 50개 있다고 생각했다. 49개가 사용 중이라면 다음 한 명을 부르고, 40개가 사용 중이라면 열 명을 부르면 된다.

[처음 작성한 코드](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/blob/2c3d8ffecf/src/main/java/io/hhplus/concert/domain/waiting/WaitingService.java#L25-L37)도 그 계산을 그대로 옮긴 모양이었다.

```java
var tokensToActivate =
    waitingTokenRepository
        .getTokensByStatus(
            TokenStatus.WAITING,
            waitingSize
                - activeTokens.size()
        );
```

`waitingSize`는 50이었다. [결제 처리 중에](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/blob/2c3d8ffecf/src/main/java/io/hhplus/concert/application/payment/PaymentFacade.java#L38-L42) 사용하던 토큰을 만료시키고 이 함수를 호출했다. 결제까지 가지 않고 이탈한 사람도 있으니 [스케줄러가 호출하는 코드](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/blob/2c3d8ffecf/src/main/java/io/hhplus/concert/application/waiting/WaitingFacade.java#L25-L28)에서도 만료된 토큰을 정리한 뒤 빈자리를 채웠다.

이렇게 하면 지금 몇 명을 더 들여보낼지는 계산할 수 있다. 그런데 애초에 창구를 왜 50개로 정했을까?

## 2. 사용자 한 명을 요청 몇 건으로 계산할 수 있을까?

당시 [대기열 설계 문서](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/blob/main/document/queue-with-redis.md)에 적어 둔 예매 과정을 다시 펼쳐 봤다.

**공연 조회 → 일정 조회 → 좌석 조회 → 예약 → 결제**

한 번에 성공하면 다섯 단계다. 여기에 재시도 한 번을 더해 사용자 한 명당 트랜잭션 여섯 건으로 가정했다. 서버의 분당 처리량을 이 숫자로 나누면 분당 몇 명을 입장시킬지 계산할 수 있겠다고 생각했다.

지금 다시 읽으면서 두 군데에서 멈췄다.

첫째, 저 다섯 단계는 사용자가 호출하는 API를 세어 본 것이다. HTTP 요청 한 건이 DB 트랜잭션 한 건과 항상 일치하는 건 아니다. 같은 한 건이라도 좌석 목록을 읽을 때와 여러 사람이 같은 좌석을 선점하려 할 때는 DB에서 기다리는 시간이 다를 수 있다. 당시 문서에는 요청당 실제로 몇 개의 DB 트랜잭션이 실행됐는지 측정한 값이 없다.

둘째, 여섯 번이라는 숫자에는 **언제 요청이 몰리는지**가 빠져 있다.

예매 화면에 들어온 50명이 좌석을 고르는 중이라고 해 보자. 화면이 자동으로 갱신되지 않는다면, 모두가 고민하는 몇 초 동안 좌석 예약 요청은 한 건도 없을 수 있다. 잠시 뒤 50명이 같은 순간에 예약을 누르면 50건이 들어온다. 그중 20명이 좌석을 놓치고 곧바로 한 번씩 더 시도하면 짧은 시간에 예약 요청만 70건이다.

설명을 위해 가정한 상황이지만, 여기서 내가 놓친 부분이 보였다. **대기열에서 한 명도 더 들여보내지 않았는데 서버가 처리할 일이 늘었다.**

## 3. 입장 속도와 안에 머무는 인원

그렇다면 새로 들어오는 사람의 수를 일정하게 제한하면 어떨까?

이번에는 매초 10명씩 입장시킨다고 가정해 보자. 모두가 30초 만에 나간다면, 30초가 지난 뒤부터는 매초 10명이 들어오고 10명이 나가면서 약 300명이 안에 머문다.

좌석을 잡기 어려워져서 한 사람이 3분씩 머문다면 어떻게 될까? 같은 속도로 들여보내도 안에 있는 사람은 약 1,800명까지 늘어난다. 입장 속도를 정하고 나서도 여전히 안에 몇 명이 있는지 살펴야 하는 이유다.

Redis로 대기열을 옮기면서 [두 조건을 함께 사용했다](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/commit/6aaa5373f0efdfae3aff8cd71d782c65a53168d1). 활성 토큰 수를 먼저 확인하고, 임계값에 가까워지면 그 회차의 입장을 건너뛰었다. 여유가 있으면 대기열 앞에서 정해 둔 수만큼 꺼내도록 했다.

이때 흥미로운 문제가 하나 생겼다. 결제 코드에 다음 두 줄이 여전히 남아 있었다.

```java
tokenService.expireToken(token);
queueService.activateTokens();
```

예전에는 빈 창구를 채우는 함수였다. 이제는 조건이 맞으면 대기자 한 묶음을 꺼내는 함수다. 결제 여러 건이 비슷한 시각에 끝나면 스케줄러의 실행 간격과 무관하게 이 함수도 여러 번 호출될 수 있었다.

결국 [결제 처리에서 두 번째 줄을 지웠다](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/commit/b33fdb0f8083c33d80b6d946645593890114173c). 이후 [결제 성공 이벤트를 받는 쪽](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/blob/main/src/main/java/io/hhplus/concert/interfaces/event/queue/QueueEventListener.java#L16-L19)에서는 토큰을 만료시키고, 다음 입장은 스케줄러가 결정하도록 했다.

덕분에 결제가 끝났다는 신호는 그대로 활용하면서, 새로 몇 명을 언제 들여보낼지는 따로 조정할 수 있었다. 그 대가로 서버에 여유가 있어도 대기열 맨 앞에 있는 사람은 다음 실행까지 기다려야 했다.

## 4. 가상 사용자 수를 절반으로 줄여 봤다

과제 후반에는 k6로 [두 가지 부하테스트](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/blob/main/document/load-test.md)를 진행했다. 하나는 대기 토큰을 발급받고 입장할 수 있을 때까지 순서를 반복해서 조회하는 테스트였다. 다른 하나는 대기열을 거쳐 좌석을 예약하고 결제까지 진행하는 테스트였다.

첫 번째 테스트에서 가상 사용자 300명이 접속했을 때 연결 거부 오류가 발생했다. 예매 화면에 들어오는 인원을 아무리 잘 조절해도 대기 순서를 확인하는 요청은 그보다 먼저 서버가 처리해야 한다.

두 번째 테스트에서는 동시에 시나리오를 반복하는 가상 사용자 수를 바꿨다. 당시 기록에서 가장 눈에 들어온 건 이 두 줄이었다.

| 측정값 | 100명 | 50명 |
| --- | ---: | ---: |
| HTTP 응답 시간 p95 | 1,200ms | 397.05ms |
| 시나리오 반복 횟수 | 1,579회 | 1,307회 |

가상 사용자 수를 절반으로 줄였을 때 시나리오 반복 횟수는 약 17% 줄었다. 반면 전체 HTTP 요청의 95%가 응답을 받기까지 걸린 시간은 약 1.2초에서 0.4초로 짧아졌다.

당시에는 이 결과를 보고 한 번에 입장시키는 인원을 50명으로 낮춰 보자는 의견을 남겼다. 그런데 처음 던진 질문을 떠올리면 여기서도 ‘50명’의 의미를 따져 봐야 한다.

**k6에서 50명은 대기부터 결제까지 시나리오를 반복하는 가상 사용자 수다. 스케줄러가 한 번에 몇 명을 들여보냈는지는 따로 측정해야 한다.**

예약에 실패해 결제 전에 반복이 끝나는 경우도 있어 반복 횟수를 결제 성공 건수로 볼 수도 없다. 이 실험으로는 적절한 입장 인원이나 결제 직후 빈자리를 채우는 방식과의 성능 차이까지 알 수 없었다.

## 5. 한 번에 들여보내는 수를 줄이면 부하도 줄어들까?

[당시 설정을 바꾼 커밋](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/commit/770fe1f555fe85e9d3034b112f61f95fd27e95d3)을 보니 한 번에 꺼내도록 넘긴 값은 100에서 50으로 줄었다. 그런데 같은 커밋에서 스케줄러가 작업을 끝내고 다음 실행까지 기다리는 시간도 10초에서 1초로 바뀌었다.

회당 인원을 대기 시간으로 나눠 보면 초당 10명에서 50명으로 오히려 늘어난 셈이다. 이 값은 설정을 비교한 계산이고 실제로 센 입장 인원은 아니다. 설계 문서에는 1초와 10초가 함께 적혀 있어 10초가 의도한 값이었는지는 확인하기 어렵다.

실제 입장 수를 알려면 더 살펴볼 것도 있다. [스케줄러](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/blob/770fe1f555fe85e9d3034b112f61f95fd27e95d3/src/main/java/io/hhplus/concert/interfaces/scheduler/queue/QueueScheduler.java#L16-L18)는 `fixedDelay`를 사용해 작업 시간만큼 실행 간격이 더 길어진다. [Redis 조회 코드](https://github.com/YoungWonBackendStudy/HHPlus-Concert-Reservation/blob/770fe1f555fe85e9d3034b112f61f95fd27e95d3/src/main/java/io/hhplus/concert/infra/queue/WaitingQueueTokenRepositoryImpl.java#L35-L41)에서는 0부터 설정값까지 조회했다. [끝 인덱스도 포함](https://redis.io/docs/latest/commands/zrange/)하니 50을 넘겨도 대기자가 충분하면 최대 51개를 가져올 수 있었다.

지금 다시 실험한다면 먼저 **10초마다 100명과 1초마다 10명**을 비교해 보고 싶다. 두 경우 모두 10초 동안 실제로 100명이 입장했는지 기록하고, 같은 수의 좌석과 같은 재시도 조건에서 다음 세 가지를 나란히 볼 것이다.

- **대기하는 동안** 입장까지 얼마나 기다렸고, 순서 조회 요청은 초당 몇 건이었을까?
- **입장한 직후** 좌석 조회와 예약 요청이 어느 순간에 몰렸고, 예약 재시도와 DB 잠금 대기 시간은 어떻게 변했을까?
- **예매를 마칠 때까지** 분당 몇 명이 결제에 성공했고, 대기열에 들어온 순간부터 결제까지 얼마나 걸렸을까?

같은 수의 사람을 더 잘게 나눠 들여보냈을 때 예약 충돌이 줄어드는지, 아니면 대기 시간만 길어지는지 궁금하다.

## 마치며

처음에는 대기 순번이 빨리 줄어들면 좋은 대기열이라고 생각했다.

그런데 대기열에서 10초를 덜 기다린 사람이 좌석을 잡지 못해 30초 동안 예약 버튼을 다시 누르고 있다면 어떨까? 순번을 보여 주는 화면만 보면 개선된 것처럼 보일 것이다.

과제를 끝내고 2년이 지난 지금도 우리 서버에 몇 명씩 들여보내는 게 가장 좋았는지는 모르겠다. 대신 다시 대기열을 만든다면 가장 먼저 남겨 두고 싶은 기록이 생겼다.

**대기열을 통과한 사람들이 그다음에 무엇을 했고, 그중 몇 명이 예매를 끝냈는지.**

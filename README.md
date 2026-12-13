# Youngwon Tech Blog Posts

`youngwon-tech-blog`에 게시할 기술 글을 Markdown으로 모아 관리하는 저장소입니다.

## 구조

```text
ideas/          AI와 발전시키기 전의 간단한 아이디어 메모
posts/          글 초안과 발행 원고
templates/      새 글 작성용 템플릿
```

파일명이 블로그의 URL slug가 됩니다. 예를 들어 `posts/my-post.md`는 블로그에서
`/posts/my-post/`로 발행합니다.

## 글 작성

`templates/post.md`를 복사해 `posts/<slug>.md`로 만든 뒤 작성합니다. 초안은
`draft: true`, 발행할 글은 `draft: false`로 설정합니다.

지원하는 frontmatter 필드는 [SCHEMA.md](./SCHEMA.md)에 정리되어 있습니다.

아직 글의 형태가 잡히지 않은 주제는 `ideas/`에 먼저 기록합니다. 핵심 아이디어와
bullet point만 적어 두었다가 AI와 함께 `posts/`의 정식 원고로 발전시킬 수 있습니다.

## 블로그에 반영

블로그 앱은 이 저장소의 `main` 브랜치를 live loader로 읽습니다.
별도 소스 동기화나 앱 재배포 없이 발행 원고가 반영되며, 공개 미디어 URL은
아래의 검증된 OCI 자동 발행 절차를 따릅니다.

### 공개 정적 미디어 자동 발행

게시물에 사용할 원본 이미지는 `images/` 아래에 두고 발행 원고에서
`https://raw.githubusercontent.com/yw7148/blog.youngwon.me-content/main/images/<filename>`을 직접 링크합니다.
`main`에 병합하면 production GitHub Actions가 발행 원고에 실제 참조된 미디어만
`https://assets.youngwon.me/releases/blog-content/<sha256>/images/<filename>`로 발행합니다. 동일한 원본의 기존 CDN 키가 있으면 다시 사용합니다. 원본과 CDN 응답의 바이트·MIME·캐시·CORS를 검증한 뒤 URL 변경만 별도 봇 커밋으로 반영합니다. 발행 대상은 게시글에 참조된 이미지입니다.

이전 OCI URL은 불변이며 원본 파일과 GitHub URL도 유지합니다. 이미지를 수정하면 기존 CDN URL 대신 원본 raw URL로 다시 참조해야 새 이미지가 발행됩니다. PR에서는 검사만 수행하고 업로드 자격은 production environment의 main push job만 사용합니다.

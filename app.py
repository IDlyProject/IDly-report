"""IDly 리포트 백엔드: 로그인 → 메일 연동 → 분석·리포트·PDF까지 미리 만들어 둠 → 요약 → 결제(Paddle) → 전체 리포트·PDF.

- 카카오·Apple로 로그인한 사용자만 리포트를 만들고 본다. 리포트는 만든 사람만 볼 수 있다 (샘플 제외).
- 메일 비밀번호와 메일 원문은 저장하지 않는다. 분석 결과만 DB(db.py)에 둔다.
- 결제는 PAYMENT_MODE=paddle이면 Paddle 결제창 → 웹훅으로 연다. mock이면 바로 결제된 것으로 본다 (개발용).
"""

import hashlib
import imaplib
import json
import os
import re
import secrets
import smtplib
import threading
from concurrent.futures import ThreadPoolExecutor
import time
import traceback
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from html import escape
from pathlib import Path
from typing import Any, Dict, Optional

from dotenv import load_dotenv

load_dotenv()

from fastapi import FastAPI, File, Form, Request, UploadFile  # noqa: E402
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402
from pydantic import BaseModel  # noqa: E402
import httpx  # noqa: E402

import auth  # noqa: E402
import billing  # noqa: E402
import db  # noqa: E402
from imap_sync import MAX_PER_FOLDER, Credential, SyncJob, connect, start_sync  # noqa: E402
from providers import PROVIDERS, explain_login_error, get_provider, resolve_provider  # noqa: E402
from report_view import render_fragment, render_html, render_pdf, summarize, summarize_many, _money_line  # noqa: E402

PRICE = int(os.getenv("REPORT_PRICE", "4900"))
PAYMENT_MODE = os.getenv("PAYMENT_MODE", "paddle")
# 원하는 금액 결제: 새 리포트는 모두 금액을 고르는 시트를 거친다 (0원이 기본으로 골라져 있다).
# 0원(무료로 이용하기)은 결제창 없이 바로 열고, 그 밖의 금액은 4,900원 가격 하나에 금액별 할인 코드를 붙인 Paddle 결제창을 연다
FREE_AMOUNT = 0
# 결제를 끄고 무료로 열던 동안 만든 리포트는 계속 열어 둔다 (그때는 paid가 저장되지 않았다)
# 리포트의 created는 서버 시간대의 naive 시각이라 같은 기준으로 바꿔 둔다
PAYWALL_FROM = datetime.fromisoformat(os.getenv("PAYWALL_FROM", "2026-11-13T14:00:00+09:00")).astimezone().replace(tzinfo=None)
KST = timezone(timedelta(hours=9))
# 보관 기간: 결제 안 한 리포트는 짧게, 결제한 리포트는 사용자가 지우거나 탈퇴할 때까지 (최대 1년)
UNPAID_DAYS = int(os.getenv("UNPAID_REPORT_DAYS", "7"))
PAID_DAYS = int(os.getenv("PAID_REPORT_DAYS", "365"))
SAMPLE_ENABLED = os.getenv("IDLY_SAMPLE", "1") == "1"
# Google Analytics 4 측정 ID (G-…). 비어 있으면 통계 스크립트를 싣지 않는다 (static/analytics.js)
GA_ID = os.getenv("GA_MEASUREMENT_ID", "").strip()
# Meta 픽셀 ID (숫자만). 비어 있거나 숫자가 아니면 화면에 넘기지 않아 픽셀을 싣지 않는다
META_PIXEL_ID = os.getenv("META_PIXEL_ID", "").strip()
if not re.fullmatch(r"\d{6,20}", META_PIXEL_ID):
    META_PIXEL_ID = ""
ID_LOGIN_PROVIDERS = {"naver", "nate"}
# 1이면 실패 응답에 debug(메일 서버 원문 오류·시도한 사용자 이름·스택)를 붙이고 개발용 로그인을 연다. 배포 때는 0
DEBUG = os.getenv("IDLY_DEBUG", "1") == "1"
SESSION_COOKIE = "idly_session"
# 로그인 없이 쓸 때: 브라우저(localStorage)에 둔 무작위 토큰을 이 헤더로 보낸다. 서버는 해시만 저장한다
GUEST_HEADER = "X-IDly-Guest"
SECURE_COOKIE = auth.APP_URL.startswith("https://")
HERE = Path(__file__).parent

# 운영·문의 정보 (약관·푸터에 들어간다). 사업자 없이 운영하고, 판매·결제는 Paddle이 판매자(MoR)로 처리한다
BUSINESS = {
    "name": os.getenv("OPERATOR_NAME", "계정아파트"),
    "email": os.getenv("CONTACT_EMAIL", "idly1apt@gmail.com"),
    "privacy_officer": os.getenv("PRIVACY_OFFICER", ""),
    "seller": "Paddle.com Market Limited (Merchant of Record)",
    "effective_date": os.getenv("TERMS_EFFECTIVE_DATE", "2026년 10월 2일"),
}

app = FastAPI(title="IDly report")

FEEDBACK_LIMIT = 3
FEEDBACK_WINDOW = 60 * 60
FEEDBACK_IMAGE_LIMIT = 5 * 1024 * 1024
_feedback_buckets: Dict[str, tuple[int, float]] = {}
_feedback_lock = threading.Lock()
OFFICE_LIMIT = 5
OFFICE_WINDOW = 60 * 60
# 제휴 문의의 서비스 규모(월 사용자 수). 필드 이름 employees는 API 호환을 위해 그대로 둔다
OFFICE_EMPLOYEES = ("1만 명 미만", "1만~10만 명", "10만~100만 명", "100만 명 이상")
_office_buckets: Dict[str, tuple[int, float]] = {}
_office_lock = threading.Lock()


class ApiError(Exception):
    """사용자에게 보여줄 메시지 + 디버그 정보(DEBUG일 때만 응답에 붙는다). 비밀번호는 절대 넣지 않는다."""

    def __init__(self, status: int, message: str, debug: Optional[Dict[str, Any]] = None):
        self.status, self.message, self.debug = status, message, debug or {}


@app.exception_handler(ApiError)
def _api_error(request: Request, exc: ApiError):
    print(f"[api] {request.method} {request.url.path} -> {exc.status} {exc.message} {json.dumps(exc.debug, ensure_ascii=False, default=str)}")
    body: Dict[str, Any] = {"detail": exc.message}
    if DEBUG:
        body["debug"] = exc.debug
    return JSONResponse(body, status_code=exc.status)


@app.exception_handler(Exception)
def _unexpected(request: Request, exc: Exception):
    trace = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    print(f"[api] {request.method} {request.url.path} -> 500\n{trace}")
    body: Dict[str, Any] = {"detail": "서버에서 문제가 생겼어요. 잠시 후 다시 시도해주세요."}
    if DEBUG:
        body["debug"] = {"error": repr(exc), "traceback": trace}
    return JSONResponse(body, status_code=500)


# --- 리포트 (메모리 + DB) ---------------------------------------------------------

class Report:
    def __init__(self, email: str, user_id: Optional[str], job: Optional[SyncJob] = None,
                 data: Optional[Dict[str, Any]] = None, report_id: Optional[str] = None, guest: Optional[str] = None):
        self.id = report_id or secrets.token_urlsafe(16)
        self.user_id = user_id
        # 로그인 없이 만든 리포트의 주인 (게스트 토큰 해시)
        self.guest = guest
        # 서버가 다시 켜져서 진행 중이던 분석이 끊겼다
        self.interrupted = False
        self.email = email
        self.job = job
        self._data = data
        self.paid = False
        self.created = datetime.now()
        self._pdf: Optional[bytes] = None
        self._pdf_lock = threading.Lock()

    @property
    def data(self) -> Optional[Dict[str, Any]]:
        return self._data if self._data is not None else (self.job.report if self.job else None)

    @property
    def sample(self) -> bool:
        return bool(self.data and self.data.get("sample"))

    @property
    def status(self) -> str:
        if self.data is not None:
            return "완료"
        if self.interrupted:
            return "중단됨"
        return self.job.status if self.job else "실패"

    def save(self) -> None:
        if not self.sample:
            db.save_report(self.id, self.user_id, self.email, self.created, self.data, self.paid, self.guest)

    def pdf(self) -> bytes:
        with self._pdf_lock:
            if self._pdf is None:
                self._pdf = render_pdf(render_html(self.data, self.email, self.created))
            return self._pdf

    def prepare_pdf(self) -> None:
        """결제 전에 PDF를 미리 만들어 둔다. 결제는 다 만든 리포트를 받는 값이라, 결제하면 바로 내려받게 한다.
        찾은 계정이 없으면 팔 것이 없으니 만들지 않는다."""
        if self.data is None or self._pdf is not None or not summarize(self.data)["accounts"]:
            return

        def run() -> None:
            try:
                self.pdf()
            except Exception as e:  # PDF는 내려받을 때 다시 만들어 볼 수 있다
                print(f"[pdf] {self.id} 미리 만들기 실패: {e!r}")

        _pdf_pool.submit(run)


_reports: Dict[str, Report] = {}
# Playwright(크로뮴)는 무거워서 PDF는 한 번에 하나씩 만든다
_pdf_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pdf")


def _load_saved() -> None:
    """서버를 켤 때 DB의 리포트를 불러온다. 결과가 없는(분석 중에 끊긴) 것은 '중단됨'으로."""
    for row in db.load_reports():
        report = Report(row["mailbox"], row["user_id"], data=row["data"], report_id=row["id"], guest=row.get("guest"))
        report.created = datetime.fromisoformat(row["created"])
        report.paid = bool(row["paid"])
        report.interrupted = row["data"] is None
        _reports[report.id] = report
        report.prepare_pdf()


_load_saved()


def _purge() -> None:
    now = datetime.now()
    for rid in db.delete_reports_before(now - timedelta(days=UNPAID_DAYS), paid=False) + \
            db.delete_reports_before(now - timedelta(days=PAID_DAYS), paid=True):
        _reports.pop(rid, None)
    for rid in [rid for rid, r in _reports.items() if r.sample and r.created < now - timedelta(days=1)]:
        _reports.pop(rid, None)


# --- 로그인 ------------------------------------------------------------------------

def _user(request: Request) -> Optional[Dict[str, Any]]:
    return db.session_user(request.cookies.get(SESSION_COOKIE, ""))


class OfficeInquiry(BaseModel):
    company: str
    name: str
    contact: str
    employees: str
    message: str = ""
    website: str = ""  # 사람에게는 보이지 않는 칸. 채워져 있으면 봇이다


def _office_failed() -> "ApiError":
    return ApiError(503, f"문의를 보내지 못했어요. 잠시 후 다시 시도하거나 {BUSINESS['email']}로 메일을 보내 주세요.")


def _send_office_mail(company: str, name: str, contact: str, employees: str, message: str) -> None:
    """Gmail은 로그인한 계정으로만 보낼 수 있어서, 보내는 사람은 SMTP 계정이고 받는 곳이 조직 메일이다."""
    user = os.getenv("SMTP_USER", "").strip()
    password = os.getenv("SMTP_PASSWORD", "").strip()
    if not user or not password:
        print("[office] SMTP_USER / SMTP_PASSWORD 미설정")
        raise _office_failed()
    mail = EmailMessage()
    mail["Subject"] = f"[IDly 기업 서비스 문의] {company}"
    mail["From"] = user
    mail["To"] = BUSINESS["email"]
    # 연락처가 메일 주소면 답장 한 번으로 담당자에게 간다
    if re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", contact):
        mail["Reply-To"] = contact
    mail.set_content(f"회사명: {company}\n담당자명: {name}\n연락처: {contact}\n서비스 규모(월 사용자): {employees}\n\n문의 내용:\n{message or '(없음)'}\n")
    host = os.getenv("SMTP_HOST", "smtp.gmail.com").strip()
    port = int(os.getenv("SMTP_PORT", "465"))
    try:
        if port == 465:
            with smtplib.SMTP_SSL(host, port, timeout=15) as smtp:
                smtp.login(user, password)
                smtp.send_message(mail)
        else:
            with smtplib.SMTP(host, port, timeout=15) as smtp:
                smtp.starttls()
                smtp.login(user, password)
                smtp.send_message(mail)
    except (smtplib.SMTPException, OSError) as e:
        print(f"[office] 메일 발송 실패: {type(e).__name__}")
        raise _office_failed()


@app.post("/api/office-inquiry", status_code=204)
def office_inquiry(body: OfficeInquiry, request: Request):
    """기업 서비스 문의를 조직 메일(CONTACT_EMAIL)로 보낸다. 서버에는 저장하지 않는다."""
    if body.website:
        return Response(status_code=204)
    # 메일 제목에 들어가는 값이라 줄바꿈을 없앤다
    company, name, contact = (" ".join(v.split()) for v in (body.company, body.name, body.contact))
    message = body.message.strip()
    if not 1 <= len(company) <= 100:
        raise ApiError(400, "회사명을 입력해 주세요.")
    if not 1 <= len(name) <= 50:
        raise ApiError(400, "담당자명을 입력해 주세요.")
    if not 5 <= len(contact) <= 100:
        raise ApiError(400, "연락받을 전화번호나 이메일을 입력해 주세요.")
    if body.employees not in OFFICE_EMPLOYEES:
        raise ApiError(400, "서비스 규모를 골라 주세요.")
    if len(message) > 1000:
        raise ApiError(400, "문의 내용은 1,000자 이내로 입력해 주세요.")
    ip = request.client.host if request.client else "unknown"
    now = time.monotonic()
    with _office_lock:
        count, reset_at = _office_buckets.get(ip, (0, now + OFFICE_WINDOW))
        if now >= reset_at:
            count, reset_at = 0, now + OFFICE_WINDOW
        if count >= OFFICE_LIMIT:
            raise ApiError(429, "문의는 한 시간에 5번까지 보낼 수 있어요.")
        _office_buckets[ip] = (count + 1, reset_at)
        if len(_office_buckets) >= 5000:
            for key, bucket in list(_office_buckets.items()):
                if bucket[1] <= now:
                    del _office_buckets[key]
    _send_office_mail(company, name, contact, body.employees, message)
    return Response(status_code=204)


# --- 7일 PoC 참여 (docs/poc-7day-plan.md 실험 A) -----------------------------------
# 써 보고 싶었던 구독권: 월 1만 원 이하면 무엇이든 직접 적는다. 가장 많이 고른 1위 구독권 하나만, 그걸 고른 사람 모두에게 준다.
# 아래는 빨리 고르라고 보여 주는 예시일 뿐이다 (가격은 팀이 확인해서 POC_REWARDS로 바꾼다)
POC_REWARDS = tuple(r.strip() for r in os.getenv(
    "POC_REWARDS", "네이버플러스 멤버십,쿠팡 와우,밀리의서재,넷플릭스 광고형,티빙 광고형,왓챠,배민클럽,굿노트").split(",") if r.strip())
POC_REWARD_CAP = int(os.getenv("POC_REWARD_CAP", "10000"))  # 월 요금 상한 (원). 화면 안내에만 쓰고, 넘는지는 팀이 지급 전에 확인한다
# 참여 마감 (한국 시간). 지나면 참여를 받지 않고, 화면은 카운트다운 대신 마감 안내를 보여 준다
POC_DEADLINE = datetime.fromisoformat(os.getenv("POC_DEADLINE", "2026-12-06T23:59:00+09:00"))
POC_MIN_SERVICES = 1  # 서비스 하나만 적어도 참여된다. 여러 번 내도 되지만 구독권은 연락처당 한 번 (사용자 결정 12/2)
POC_MAX_SERVICES = 10
POC_REASON_MIN = 20  # 성의 없는 후기를 거르는 기준 (기획안 리스크 대응: 서비스당 최소 20자)
POC_LIMIT = 30  # IP당 시간당. 학교·카페 와이파이는 여러 명이 한 IP를 쓰므로 넉넉하게 둔다
POC_PROOF_MAX = 1_500_000  # 캡처 한 장 최대 크기 (바이트). 브라우저가 1280px JPEG로 줄여 보내므로 보통 300KB 안쪽
POC_PROOF_MAGIC = {"image/jpeg": b"\xff\xd8\xff", "image/png": b"\x89PNG", "image/webp": b"RIFF"}
POC_WINDOW = 60 * 60
# 응답 CSV를 내려받을 때 쓰는 비밀 값. 비어 있으면 내려받기를 막는다
POC_ADMIN_TOKEN = os.getenv("POC_ADMIN_TOKEN", "").strip()
_poc_buckets: Dict[str, tuple[int, float]] = {}
_poc_lock = threading.Lock()
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class PocService(BaseModel):
    name: str
    reason: str
    instead: str = ""
    comeback: str = ""
    proof: str = ""  # 써 봤다는 캡처: data:image/jpeg;base64,... (브라우저에서 줄여서 보낸다)


class PocEntry(BaseModel):
    services: list[PocService]
    reward: str
    reward_other: str = ""
    contact_type: str = "email"  # "email" | "phone": 구독권 받을 곳
    email: str  # 연락처 값. 이름은 예전 그대로 두고 전화번호도 여기로 받는다
    privacy: bool = False
    share: bool = False
    source: Dict[str, str] = {}
    website: str = ""  # 봇 거르는 숨은 칸


def _one_line(value: str, limit: int) -> str:
    return " ".join(value.split())[:limit]


def _proof(value: str, name: str) -> tuple:
    """data URL 캡처를 확인해 (mime, base64)로. 이미지가 아니거나 너무 크면 거절한다."""
    import base64
    import binascii
    head, _, data = value.partition(",")
    mime = head.removeprefix("data:").removesuffix(";base64")
    if not head.endswith(";base64") or mime not in POC_PROOF_MAGIC:
        raise ApiError(400, f"'{name}'를 써 봤다는 캡처를 붙여 주세요.")
    try:
        raw = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError):
        raise ApiError(400, f"'{name}' 캡처를 읽지 못했어요. 다른 이미지로 붙여 주세요.")
    if len(raw) > POC_PROOF_MAX:
        raise ApiError(400, f"'{name}' 캡처가 너무 커요. 다른 이미지로 붙여 주세요.")
    if not raw.startswith(POC_PROOF_MAGIC[mime]):
        raise ApiError(400, f"'{name}' 캡처를 읽지 못했어요. 다른 이미지로 붙여 주세요.")
    return mime, data


POC_PHONE_RE = re.compile(r"^01[016789]\d{7,8}$")


def _poc_contact(kind: str, value: str) -> str:
    """구독권 받을 연락처를 저장할 꼴로. 이메일은 소문자, 전화번호는 숫자만 (010-1234-5678 → 01012345678)."""
    value = value.strip()
    if kind == "phone":
        digits = re.sub(r"[\s\-.()]", "", value).removeprefix("+82")
        if digits.startswith("10"):
            digits = "0" + digits
        if not POC_PHONE_RE.match(digits):
            raise ApiError(400, "구독권을 받을 휴대폰 번호를 확인해 주세요.")
        return digits
    if len(value) > 254 or not EMAIL_RE.match(value):
        raise ApiError(400, "구독권을 받을 이메일을 확인해 주세요.")
    return value.lower()


@app.post("/api/poc", status_code=204)
def poc_entry(body: PocEntry, request: Request):
    """PoC 참여를 저장한다. 로그인 없이 받는다. 같은 연락처로 또 내면 그 참여에 서비스를 더한다
    (기록이 연락처당 하나라 구독권도 한 번만 간다)."""
    if body.website:
        return Response(status_code=204)
    if datetime.now(timezone.utc) >= POC_DEADLINE:
        raise ApiError(410, "참여가 마감됐어요. 관심 가져 주셔서 고마워요.")
    services = []
    proofs = []
    for s in body.services:
        name = _one_line(s.name, 50)
        if not name:
            continue
        reason = _one_line(s.reason, 300)
        if len(reason) < POC_REASON_MIN:
            raise ApiError(400, f"'{name}'에서 실망했던 점을 {POC_REASON_MIN}자 이상 적어 주세요.")
        proofs.append(_proof(s.proof, name))
        services.append({"name": name, "reason": reason,
                         "instead": _one_line(s.instead, 100), "comeback": _one_line(s.comeback, 300)})
    if len({s["name"].lower() for s in services}) < POC_MIN_SERVICES:
        raise ApiError(400, f"서로 다른 서비스를 {POC_MIN_SERVICES}개 이상 적어 주세요.")
    if len(services) > POC_MAX_SERVICES:
        raise ApiError(400, f"서비스는 {POC_MAX_SERVICES}개까지 적을 수 있어요.")
    # 예시에서 골랐으면 reward, 직접 적었으면 reward_other에 이름이 온다
    reward = _one_line(body.reward_other if body.reward in ("", "직접 적기") else body.reward, 40)
    if not reward:
        raise ApiError(400, "써 보고 싶었던 구독권을 골라 주거나 적어 주세요.")
    contact = _poc_contact(body.contact_type, body.email)
    if not body.privacy or not body.share:
        raise ApiError(400, "필수 동의 두 가지에 체크해 주세요.")
    source = {k: _one_line(str(v), 100) for k, v in body.source.items()
              if k in ("utm_source", "utm_medium", "utm_campaign", "utm_content", "ref")}
    ip = request.client.host if request.client else "unknown"
    now = time.monotonic()
    with _poc_lock:
        count, reset_at = _poc_buckets.get(ip, (0, now + POC_WINDOW))
        if now >= reset_at:
            count, reset_at = 0, now + POC_WINDOW
        if count >= POC_LIMIT:
            raise ApiError(429, "잠시 후 다시 시도해 주세요.")
        _poc_buckets[ip] = (count + 1, reset_at)
    if not db.add_poc_entry(contact, services, reward, source, body.share, proofs, max_services=POC_MAX_SERVICES):
        raise ApiError(400, f"한 연락처로 적을 수 있는 서비스는 모두 {POC_MAX_SERVICES}개까지예요.")
    _poc_rank_cache["data"] = None  # 방금 참여한 사람이 랭킹에 바로 반영된 걸 보게
    return Response(status_code=204)


POC_RANK_SIZE = 40  # 가로 띠는 위 10개, 전체 순위 시트는 40위까지
POC_RANK_MIN = 1  # 아래 목록에 없는 새 서비스도 한 명이 적으면 바로 올린다 (사용자 요청). 장난 입력은 증빙 캡처·후기 20자로 거른다
_poc_rank_cache: Dict[str, Any] = {"at": 0.0, "data": None}

# 처음부터 순위에 올려 두는 서비스: 국내 20~30대가 많이 쓰는 구독 서비스 (순서는 팀 추정, 같은 후기 수일 때 이 순서로 놓인다).
# (보여 줄 이름, 로고를 가져올 도메인, 같은 서비스로 셀 다른 표기들)
POC_POPULAR = (
    ("유튜브 프리미엄", "youtube.com", ("유튜브", "youtube", "youtubepremium", "유튜브뮤직")),
    ("넷플릭스", "netflix.com", ("netflix",)),
    ("쿠팡 와우", "coupang.com", ("쿠팡", "쿠팡와우멤버십", "로켓와우", "coupang")),
    ("배민클럽", "baemin.com", ("배달의민족", "배민", "배민클럽")),
    ("티빙", "tving.com", ("tving",)),
    ("쿠팡플레이", "coupangplay.com", ("coupangplay",)),
    ("네이버플러스 멤버십", "naver.com", ("네이버플러스", "네이버멤버십", "naverplus")),
    ("디즈니+", "disneyplus.com", ("디즈니플러스", "disney+", "disneyplus")),
    ("챗GPT", "chatgpt.com", ("chatgpt", "챗지피티", "chatgptplus", "openai")),
    ("멜론", "melon.com", ("melon",)),
    ("스포티파이", "spotify.com", ("spotify",)),
    ("웨이브", "wavve.com", ("wavve",)),
    ("왓챠", "watcha.com", ("watcha", "왓챠피디아")),
    ("밀리의서재", "millie.co.kr", ("밀리", "millie")),
    ("리디", "ridibooks.com", ("리디북스", "리디셀렉트", "ridi")),
    ("노션", "notion.so", ("notion", "노션플러스")),
    ("캡컷", "capcut.com", ("capcut",)),
    ("굿노트", "goodnotes.com", ("goodnotes",)),
    ("듀오링고", "duolingo.com", ("duolingo",)),
    ("클래스101", "class101.net", ("class101",)),
    ("지니뮤직", "genie.co.kr", ("지니", "genie")),
    ("컬리멤버스", "kurly.com", ("컬리", "마켓컬리", "kurly")),
    ("요기요", "yogiyo.co.kr", ("yogiyo", "요기패스")),
    ("야놀자", "yanolja.com", ("yanolja",)),
)


def _service_key(name: str) -> str:
    return re.sub(r"\s+", "", name).lower()


_POPULAR_BY_KEY: Dict[str, int] = {}
for _i, (_name, _domain, _aliases) in enumerate(POC_POPULAR):
    for _alias in (_name, *_aliases):
        _POPULAR_BY_KEY[_service_key(_alias)] = _i


@app.get("/api/poc/ranking")
def poc_ranking():
    """참여자가 많이 적은 서비스 순위. 서비스 이름·로고 도메인·적은 사람 수만 보여 준다 (후기·이메일은 내보내지 않는다).
    많이 쓰는 서비스(POC_POPULAR)는 0명이어도 처음부터 올려 둔다. 한 사람이 같은 서비스를 두 번 적어도 한 번으로 센다.
    1분 동안 같은 결과를 돌려준다."""
    now = time.monotonic()
    if _poc_rank_cache["data"] is not None and now - _poc_rank_cache["at"] < 60:
        return _poc_rank_cache["data"]
    counts: Dict[str, int] = {}
    spellings: Dict[str, Dict[str, int]] = {}
    entries = db.poc_entries()
    for e in entries:
        seen = set()
        for s in json.loads(e["services"]):
            raw = _service_key(s["name"])
            if not raw:
                continue
            # 많이 쓰는 서비스는 다른 표기도 한곳으로 모은다
            key = f"#{_POPULAR_BY_KEY[raw]}" if raw in _POPULAR_BY_KEY else raw
            if key in seen:
                continue
            seen.add(key)
            counts[key] = counts.get(key, 0) + 1
            spellings.setdefault(key, {})
            spellings[key][s["name"]] = spellings[key].get(s["name"], 0) + 1
    rows = []
    for i, (name, domain, _) in enumerate(POC_POPULAR):
        rows.append({"name": name, "domain": domain, "count": counts.get(f"#{i}", 0), "order": i})
    for key, n in counts.items():
        if key.startswith("#") or n < POC_RANK_MIN:
            continue
        # 같은 서비스를 다르게 적었으면(띄어쓰기·대소문자) 가장 많이 쓴 표기로 보여 준다
        name = max(spellings[key].items(), key=lambda kv: (kv[1], kv[0]))[0]
        rows.append({"name": name, "domain": "", "count": n, "order": len(POC_POPULAR)})
    rows.sort(key=lambda r: (-r["count"], r["order"], r["name"]))
    data = {
        "participants": len(entries),
        "services": [{"name": r["name"], "domain": r["domain"], "count": r["count"]} for r in rows[:POC_RANK_SIZE]],
    }
    _poc_rank_cache.update(at=now, data=data)
    return data


def _poc_admin(token: str) -> None:
    if not POC_ADMIN_TOKEN or not secrets.compare_digest(token, POC_ADMIN_TOKEN):
        raise ApiError(404, "Not Found")


@app.get("/api/poc/proof/{entry_id}/{idx}")
def poc_proof(entry_id: str, idx: int, token: str = ""):
    """지급 전 확인용 캡처 보기. POC_ADMIN_TOKEN을 알아야 열린다."""
    import base64
    _poc_admin(token)
    proof = db.poc_proof(entry_id, idx)
    if not proof:
        raise ApiError(404, "Not Found")
    return Response(base64.b64decode(proof["data"]), media_type=proof["mime"],
                    headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


@app.get("/api/poc/export")
def poc_export(request: Request, token: str = ""):
    """집계용 CSV (서비스 한 줄에 한 행). POC_ADMIN_TOKEN을 알아야 받는다."""
    _poc_admin(token)
    import csv
    from urllib.parse import quote
    import io
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["entry_id", "created", "email", "reward", "share_ok", "utm_source", "utm_medium", "utm_campaign",
                "service", "reason", "instead", "comeback", "proof_url"])
    for e in db.poc_entries():
        src = json.loads(e["source"] or "{}")
        for idx, s in enumerate(json.loads(e["services"])):
            proof_url = f"{str(request.base_url).rstrip('/')}/api/poc/proof/{e['id']}/{idx}?token={quote(token)}"
            w.writerow([e["id"], e["created"], e["email"], e["reward"], e["share_ok"], src.get("utm_source", ""),
                        src.get("utm_medium", ""), src.get("utm_campaign", ""),
                        s["name"], s["reason"], s["instead"], s["comeback"], proof_url])
    return Response("\ufeff" + out.getvalue(), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": "attachment; filename=idly-poc.csv"})


def _feedback_screen(path: str) -> str:
    screen = path.split("?", 1)[0].lstrip("#")
    if screen.startswith("r="):
        return "리포트"
    return {
        "": "시작 화면", "/": "시작 화면", "home": "홈", "connect": "메일 연결",
        "help": "도움말", "sample": "샘플 리포트", "join": "이벤트 참여", "event": "이벤트 안내", "about": "선택 정보",
    }.get(screen, screen or "(미제공)")


@app.post("/api/feedback", status_code=204)
async def submit_feedback(request: Request, message: str = Form(...), screenPath: str = Form(""),
                          images: Optional[list[UploadFile]] = File(default=None)):
    """웹앱과 같은 디스코드 제보 형식. 웹훅 주소는 서버에만 둔다."""
    message = message.strip()
    if not 5 <= len(message) <= 500:
        raise ApiError(400, "제보 내용은 5~500자로 입력해 주세요.")
    if len(screenPath) > 200:
        raise ApiError(400, "화면 정보가 너무 길어요.")
    images = images or []
    if len(images) > 5:
        raise ApiError(400, "이미지는 최대 5장까지 첨부할 수 있어요.")

    files = {}
    for index, image in enumerate(images):
        if not (image.content_type or "").startswith("image/"):
            raise ApiError(400, "이미지 파일만 첨부할 수 있어요.")
        data = await image.read(FEEDBACK_IMAGE_LIMIT + 1)
        if len(data) > FEEDBACK_IMAGE_LIMIT:
            raise ApiError(400, "이미지는 장당 5MB 이하로 첨부해 주세요.")
        files[f"files[{index}]"] = (f"feedback_{index}.png", data, image.content_type)

    webhook = os.getenv("DISCORD_WEBHOOK_URL", "")
    if not webhook:
        print("[feedback] DISCORD_WEBHOOK_URL 미설정")
        raise ApiError(503, "제보를 보낼 수 없어요. 잠시 후 다시 시도해 주세요.")

    ip = request.client.host if request.client else "unknown"
    now = time.monotonic()
    with _feedback_lock:
        count, reset_at = _feedback_buckets.get(ip, (0, now + FEEDBACK_WINDOW))
        if now >= reset_at:
            count, reset_at = 0, now + FEEDBACK_WINDOW
        if count >= FEEDBACK_LIMIT:
            raise ApiError(429, "제보는 한 시간에 3번까지 보낼 수 있어요.")
        _feedback_buckets[ip] = (count + 1, reset_at)
        if len(_feedback_buckets) >= 5000:
            for key, bucket in list(_feedback_buckets.items()):
                if bucket[1] <= now:
                    del _feedback_buckets[key]

    user = _user(request)
    payload = {
        "username": "IDly 에러 제보",
        "embeds": [{
            "title": "🐛 버그 / 불편사항 제보", "color": 0xff4444,
            "fields": [
                {"name": "내용", "value": message},
                {"name": "화면", "value": f"리포트 · {_feedback_screen(screenPath)}", "inline": True},
                {"name": "유저", "value": (user or {}).get("email") or "익명", "inline": True},
            ],
            **({"image": {"url": "attachment://feedback_0.png"}} if files else {}),
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }],
    }
    avatar = os.getenv("DISCORD_WEBHOOK_AVATAR_URL", "")
    if avatar:
        payload["avatar_url"] = avatar
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            if files:
                response = await client.post(webhook, data={"payload_json": json.dumps(payload)}, files=files)
            else:
                response = await client.post(webhook, json=payload)
            response.raise_for_status()
    except httpx.HTTPError as exc:
        reason = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else type(exc).__name__
        print(f"[feedback] Discord 전송 실패: {reason}")
        raise ApiError(502, "제보 전송에 실패했어요. 다시 시도해 주세요.") from exc


def _guest(request: Request) -> Optional[str]:
    """게스트 토큰의 해시. 토큰 자체는 저장하지 않는다 (DB가 새어도 남의 리포트를 열 수 없게)."""
    token = request.headers.get(GUEST_HEADER, "").strip()
    if not 32 <= len(token) <= 128:
        return None
    return hashlib.sha256(token.encode()).hexdigest()


def _owns(report: "Report", request: Request) -> bool:
    if report.user_id:
        return (_user(request) or {}).get("id") == report.user_id
    return bool(report.guest) and _guest(request) == report.guest


def _same_owner(a: "Report", b: "Report") -> bool:
    """결제를 함께 열 리포트인지: 같은 계정, 또는 같은 브라우저의 게스트."""
    return (a.user_id, a.guest) == (b.user_id, b.guest) and bool(a.user_id or a.guest)


def _require_user(request: Request, terms: bool = True) -> Dict[str, Any]:
    user = _user(request)
    if user is None:
        raise ApiError(401, "로그인이 필요해요.")
    if terms and not user["terms_at"]:
        raise ApiError(403, "약관 동의가 필요해요.")
    return user


@app.get("/auth/kakao")
def kakao_start():
    if not auth.KAKAO_KEY:
        raise ApiError(404, "카카오 로그인이 설정되지 않았어요.")
    state = auth.new_state()
    response = RedirectResponse(auth.kakao_authorize_url(state))
    response.set_cookie("idly_oauth_state", state, max_age=600, httponly=True, samesite="lax", secure=SECURE_COOKIE)
    return response


def _popup_result(user: Optional[Dict[str, Any]], message: str = "") -> HTMLResponse:
    """카카오 로그인 팝업 창의 마지막 화면: 원래 창에 결과를 알리고 닫힌다. 팝업이 아니면 홈으로 간다."""
    payload = json.dumps({"type": "idly-login", "ok": user is not None, "message": message}, ensure_ascii=False)
    fallback = "/#login-error" if user is None else ("/#terms" if not user["terms_at"] else "/#home")
    response = HTMLResponse(f"""<!doctype html><meta charset="utf-8"><title>IDly 로그인</title>
<p style="font-family:sans-serif;text-align:center;margin-top:40vh">로그인하는 중이에요…</p>
<script>
  if (window.opener) {{ window.opener.postMessage({payload}, location.origin); window.close(); }}
  else {{ location.replace({json.dumps(fallback)}); }}
</script>""", headers={"Referrer-Policy": "no-referrer"})  # 이 주소의 인가 코드가 다음 화면의 referrer로 남지 않게
    if user is not None:
        response.set_cookie(SESSION_COOKIE, db.create_session(user["id"]), max_age=db.SESSION_DAYS * 86400,
                            httponly=True, samesite="lax", secure=SECURE_COOKIE)
    return response


@app.get("/auth/kakao/callback")
def kakao_callback(request: Request, code: str = "", state: str = "", error: str = ""):
    if error or not code:
        # 사용자가 카카오 동의 화면에서 취소한 경우도 여기로 온다
        return _popup_result(None, "카카오 로그인을 취소했어요." if error == "access_denied" else "카카오 로그인에 실패했어요.")
    if not state or state != request.cookies.get("idly_oauth_state"):
        print("[auth] kakao state mismatch")
        return _popup_result(None, "로그인 요청이 만료됐어요. 다시 시도해 주세요.")
    try:
        profile = auth.kakao_profile(code)
    except auth.AuthError as e:
        print(f"[auth] {e}")
        return _popup_result(None, "카카오 로그인에 실패했어요.")
    return _popup_result(db.upsert_user("kakao", profile["uid"], profile["email"], profile["name"]))


@app.get("/auth/apple/config")
def apple_config():
    """Apple JS 팝업에 넣을 공개 설정과 nonce. nonce는 쿠키에도 두고 토큰 검증 때 맞춰 본다."""
    if not auth.APPLE_CLIENT_ID:
        raise ApiError(404, "Apple 로그인이 아직 설정되지 않았어요.")
    # Apple은 Services ID에 등록한 https 주소에서만 로그인 팝업을 연다
    if not auth.APPLE_WEB_REDIRECT_URI.startswith("https://"):
        raise ApiError(400, "Apple 로그인은 https 주소에서만 쓸 수 있어요. 지금은 카카오로 로그인해 주세요.",
                       {"redirect_uri": auth.APPLE_WEB_REDIRECT_URI})
    nonce, state = auth.new_state(), auth.new_state()
    response = JSONResponse({"client_id": auth.APPLE_CLIENT_ID, "redirect_uri": auth.APPLE_WEB_REDIRECT_URI,
                             "nonce": nonce, "state": state})
    response.set_cookie("idly_oauth_nonce", nonce, max_age=600, httponly=True, samesite="lax", secure=SECURE_COOKIE)
    return response


class AppleToken(BaseModel):
    id_token: str
    user: Optional[Dict[str, Any]] = None  # 첫 로그인 때만 이름·이메일이 온다


@app.post("/auth/apple/token")
def apple_token(body: AppleToken, request: Request):
    try:
        profile = auth.apple_profile(body.id_token, request.cookies.get("idly_oauth_nonce", ""),
                                     json.dumps(body.user) if body.user else None)
    except auth.AuthError as e:
        raise ApiError(401, "Apple 로그인에 실패했어요. 다시 시도해 주세요.", {"error": str(e)})
    user = db.upsert_user("apple", profile["uid"], profile["email"], profile["name"])
    response = JSONResponse({"next": "terms" if not user["terms_at"] else "home"})
    response.set_cookie(SESSION_COOKIE, db.create_session(user["id"]), max_age=db.SESSION_DAYS * 86400,
                        httponly=True, samesite="lax", secure=SECURE_COOKIE)
    response.delete_cookie("idly_oauth_nonce")
    return response


class MockLogin(BaseModel):
    provider: str


@app.post("/auth/mock")
def mock_login(body: MockLogin, request: Request):
    """목업 로그인: 버튼을 누른 서비스 이름의 테스트 계정으로 로그인한다 (AUTH_MODE=mock일 때만).
    계정은 브라우저마다 따로 만든다 (기기 쿠키). 배포해도 다른 사람의 리포트가 보이지 않는다."""
    if auth.AUTH_MODE != "mock" or body.provider not in auth.MOCK_PROVIDERS:
        raise ApiError(404, "없는 기능이에요.")
    device = request.cookies.get("idly_device") or secrets.token_urlsafe(16)
    profile = auth.mock_profile(body.provider, device)
    user = db.upsert_user(f"mock-{body.provider}", profile["uid"], profile["email"], profile["name"])
    response = JSONResponse({"next": "terms" if not user["terms_at"] else "home"})
    response.set_cookie(SESSION_COOKIE, db.create_session(user["id"]), max_age=db.SESSION_DAYS * 86400,
                        httponly=True, samesite="lax", secure=SECURE_COOKIE)
    response.set_cookie("idly_device", device, max_age=365 * 86400, httponly=True, samesite="lax", secure=SECURE_COOKIE)
    return response


@app.get("/api/me")
def me(request: Request):
    user = _user(request)
    profile = user and db.get_profile(user["id"])
    return {
        "user": user and {"id": user["id"], "provider": user["provider"], "email": user["email"],
                          "name": user["name"], "terms": bool(user["terms_at"]), "marketing": bool(user["marketing"]),
                          "profile_asked": profile is not None, "profile": profile},
        "login": auth.providers(DEBUG),
    }


# 내부 통계용 선택 정보: 고를 수 있는 값 (화면도 이 목록으로 그린다)
PROFILE_OPTIONS = {
    "age": ["10대", "20대", "30대", "40대", "50대", "60대 이상"],
    "gender": ["여성", "남성", "기타"],
    "job": ["학생", "직장인", "자영업", "프리랜서", "주부", "구직 중", "기타"],
}


class ProfileBody(BaseModel):
    age: Optional[str] = None
    gender: Optional[str] = None
    job: Optional[str] = None


@app.post("/api/profile")
def save_profile(body: ProfileBody, request: Request):
    """모두 비워서 보내면 건너뛰기(또는 지우기)."""
    user = _require_user(request)
    values = {}
    for key, options in PROFILE_OPTIONS.items():
        value = getattr(body, key)
        if value is not None and value not in options:
            raise ApiError(400, "고를 수 없는 값이에요.")
        values[key] = value
    db.save_profile(user["id"], **values)
    return {"ok": True}


class TermsBody(BaseModel):
    terms: bool = False
    privacy: bool = False
    age14: bool = False
    marketing: bool = False


@app.post("/api/terms")
def agree(body: TermsBody, request: Request):
    user = _require_user(request, terms=False)
    if not (body.terms and body.privacy and body.age14):
        raise ApiError(400, "필수 항목에 모두 동의해 주세요.")
    db.agree_terms(user["id"], body.marketing)
    return {"ok": True}


@app.post("/api/logout")
def logout(request: Request):
    db.delete_session(request.cookies.get(SESSION_COOKIE, ""))
    response = JSONResponse({"ok": True})
    response.delete_cookie(SESSION_COOKIE)
    return response


@app.delete("/api/me")
def withdraw(request: Request):
    """회원 탈퇴: 사용자·리포트·결제 기록·세션을 지운다."""
    user = _require_user(request, terms=False)
    for rid in [rid for rid, r in _reports.items() if r.user_id == user["id"]]:
        _reports.pop(rid, None)
    db.delete_user(user["id"])
    response = JSONResponse({"ok": True})
    response.delete_cookie(SESSION_COOKIE)
    return response


def prices() -> Dict[str, Any]:
    """화면에 넘기는 고를 수 있는 금액. 0원은 늘 있고, 결제 금액은 Paddle 설정이 있을 때만 (개발 모드는 모두)."""
    paid = list(billing.AMOUNTS) if PAYMENT_MODE == "mock" else billing.amounts()
    return {"amounts": [FREE_AMOUNT, *paid]}


def _open(report: "Report") -> bool:
    """전체 리포트를 볼 수 있나: 고른 금액을 냈거나(0원 포함), 샘플, 결제를 끄고 있던 동안 만든 것, 찾은 계정이 없는 것."""
    if report.paid or report.sample or report.created < PAYWALL_FROM:
        return True
    return report.data is not None and not summarize(report.data)["accounts"]


# --- 설정·메일 서비스 -------------------------------------------------------------

@app.get("/api/config")
def config():
    return {**prices(), "payment_mode": PAYMENT_MODE, "sample": SAMPLE_ENABLED, "debug": DEBUG, "ga_id": GA_ID, "meta_pixel_id": META_PIXEL_ID,
            "contact_email": BUSINESS["email"], "business": BUSINESS, "profile_options": PROFILE_OPTIONS,
            "poc": {"rewards": POC_REWARDS, "min_services": POC_MIN_SERVICES, "max_services": POC_MAX_SERVICES, "reason_min": POC_REASON_MIN, "reward_cap": POC_REWARD_CAP,
                    "deadline": POC_DEADLINE.isoformat()}}


@app.get("/api/providers/detect")
def detect(email: str):
    """주소 도메인으로 모르는 메일(학교·회사)은 메일 서버(MX)로 서비스를 알아낸다."""
    provider = resolve_provider(email)
    keys = ("id", "name", "domains", "host", "auth", "steps", "password_label")
    # guessed: 메일 서버로 확실히 안 게 아니라 SPF로 추정했다 (화면에서 사용자가 바꿀 수 있게 알린다)
    return {**{k: provider[k] for k in keys}, "guessed": bool(provider.get("guessed"))}


@app.get("/api/providers")
def providers():
    keys = ("id", "name", "domains", "host", "auth", "steps", "password_label")
    return [{k: p[k] for k in keys} for p in PROVIDERS]


# --- 리포트 -----------------------------------------------------------------------

def _get(report_id: str, request: Request) -> Report:
    report = _reports.get(report_id)
    # 샘플은 누구나, 나머지는 만든 사람만
    if report is None or (not report.sample and not _owns(report, request)):
        raise ApiError(404, "리포트를 찾지 못했어요. 지웠거나 보관 기간이 지났을 수 있어요.")
    return report


def _paid(report_id: str, request: Request) -> Report:
    report = _get(report_id, request)
    if report.data is None:
        raise ApiError(409, "아직 분석이 끝나지 않았어요.")
    if not _open(report):
        raise ApiError(402, "금액을 고른 뒤 볼 수 있어요.")
    return report


class StartBody(BaseModel):
    email: str
    password: str
    provider: Optional[str] = None
    host: Optional[str] = None
    port: int = 993
    # 마스킹한 메일 요약을 OpenAI(국외)로 보내 분석하는 데 동의
    consented: bool = False
    # 로그인 없이 쓸 때: 약관 동의를 계정 대신 요청마다 확인한다
    terms: bool = False


@app.get("/api/my/reports")
def my_reports(request: Request):
    # 로그인했으면 계정의 리포트, 아니면 이 브라우저(게스트 토큰)의 리포트
    guest = None if _user(request) else _guest(request)
    rows = db.guest_reports(guest) if guest else db.user_reports(_require_user(request)["id"])
    items = []
    for row in rows:
        report = _reports.get(row["id"])
        if report is None:
            continue
        s = summarize(report.data) if report.data is not None else None
        items.append({
            "id": report.id, "mailbox": report.email, "created": report.created.isoformat(timespec="minutes"),
            "status": report.status, "paid": _open(report),
            "summary": s and {"accounts": s["accounts"], "subscriptions": s["subscriptions"], "security": s["security"],
                              "money": _money_line(s)},
        })
    # 홈 합계: 메일함마다 가장 최근에 끝난 리포트 하나씩 (다시 분석한 메일함을 두 번 세지 않는다)
    latest: Dict[str, Report] = {}
    for item in items:
        report = _reports[item["id"]]
        key = report.email.lower()
        if report.data is not None and (key not in latest or report.created > latest[key].created):
            latest[key] = report
    total = summarize_many([r.data for r in latest.values()]) if latest else None
    if total:
        total["money"] = _money_line(total)
    return {"reports": items, "total": total}


@app.delete("/api/reports/{report_id}")
def delete_report(report_id: str, request: Request):
    report = _get(report_id, request)
    if report.sample:
        raise ApiError(400, "샘플은 지울 수 없어요.")
    _reports.pop(report.id, None)
    db.delete_report(report.id)
    return {"ok": True}


@app.post("/api/reports")
def start_report(body: StartBody, request: Request):
    user = _user(request)
    guest = None
    if user:
        user = _require_user(request)
    else:
        guest = _guest(request)
        if guest is None:
            raise ApiError(401, "로그인하거나 '로그인 없이 사용하기'를 골라 주세요.")
        if not body.terms:
            raise ApiError(403, "약관 동의가 필요해요.")
    _purge()
    # 화면 확인용: 메일 주소와 비밀번호를 둘 다 test로 넣으면 실제 메일 없이 목업 리포트를 바로 만든다.
    # 내용은 샘플 리포트와 같고, DB에는 저장하지 않는다 (서버를 다시 켜면 사라진다)
    if body.email.strip().lower() == "test" and body.password.strip() == "test":
        if not body.consented:
            raise ApiError(400, "메일 분석 동의가 필요해요.")
        data = json.loads((HERE / "sample_report.json").read_text(encoding="utf-8"))
        data.pop("sample", None)
        data["mock"] = True
        report = Report("test@idly.kr", user["id"] if user else None, data=data, guest=guest)
        # 결제 화면도 확인할 수 있게 실제와 같이 금액 고르기를 거친다
        report.paid = False
        _reports[report.id] = report
        return {"id": report.id}
    provider = get_provider(body.provider) if body.provider else resolve_provider(body.email)
    email = body.email.strip()
    # 붙여 넣을 때 앞뒤에 딸려 온 공백은 뺀다
    password = body.password.strip()
    # Google 앱 비밀번호는 "abcd efgh ijkl mnop"처럼 띄어 써서 보여 준다. 실제 값에는 공백이 없다
    if provider and provider["id"] in ("gmail", "google_workspace"):
        password = password.replace(" ", "")
    host = (body.host or (provider or {}).get("host") or "").strip()
    # 디버그 정보: 비밀번호 자체는 넣지 않고, 흔한 입력 실수(한글 자판, 공백)만 알려 준다
    debug: Dict[str, Any] = {
        "email": email,
        "provider": provider and {"id": provider["id"], "name": provider["name"]},
        "provider_from": "client" if body.provider else "server",
        "host": host, "port": body.port,
        "password": {
            "length": len(password),
            "trimmed_whitespace": password != body.password,
            "has_non_ascii": any(ord(c) > 127 for c in password),
            "has_inner_space": " " in password,
        },
        "attempts": [],
    }
    if not body.consented:
        raise ApiError(400, "메일 분석 동의가 필요해요.", debug)
    if provider is None:
        raise ApiError(400, "알 수 없는 메일 서비스예요.", debug)
    if "password" not in provider["auth"]:
        raise ApiError(400, f"{provider['name']}은 비밀번호로 메일을 읽는 방식을 막아 두어 연동할 수 없어요. 다른 메일 주소로 해주세요.", debug)
    if not host:
        raise ApiError(400, "IMAP 서버 주소를 입력해주세요.", debug)
    # 메일 서버 로그인은 영문·숫자·기호만 보낼 수 있다. 한/영 전환 없이 입력한 경우가 많다
    if debug["password"]["has_non_ascii"]:
        raise ApiError(400, "비밀번호에 한글 같은 문자가 들어 있어요. 한/영 키를 확인하고 다시 입력해주세요.", debug)
    # 네이버·네이트는 IMAP 사용자 이름이 '아이디'다. 아이디로 먼저, 안 되면 전체 주소로 한 번 더 시도한다
    usernames = [email.split("@")[0], email] if provider["id"] in ID_LOGIN_PROVIDERS else [email]
    # 연결이 되는지 먼저 확인하고 탐색은 백그라운드로 돈다. 서버 원문 오류는 로그에만 남긴다
    cred, error = None, None
    for username in usernames:
        attempt = Credential(email, host, body.port, username, password)
        started = time.time()
        try:
            connect(attempt).logout()
            cred = attempt
            debug["attempts"].append({"username": username, "result": "ok", "ms": int((time.time() - started) * 1000)})
            break
        except imaplib.IMAP4.error as e:
            raw = e.args[0].decode(errors="replace") if e.args and isinstance(e.args[0], bytes) else str(e)
            debug["attempts"].append({"username": username, "result": "auth_failed", "server_said": raw,
                                      "ms": int((time.time() - started) * 1000)})
            error = e
            # 설정이 꺼져 있는 등 사용자 이름과 무관한 실패면 다시 시도하지 않는다
            if "username" not in raw.lower() and "invalid credentials" not in raw.lower():
                break
        except OSError as e:
            debug["attempts"].append({"username": username, "result": "connect_failed", "error": repr(e),
                                      "ms": int((time.time() - started) * 1000)})
            raise ApiError(502, f"{host}:{body.port} 메일 서버에 연결하지 못했어요. 서버 주소와 포트를 확인해주세요.", debug)
    if cred is None:
        raise ApiError(401, explain_login_error(str(error), provider), debug)
    report = Report(cred.email, user["id"] if user else None, guest=guest)
    # 새 리포트는 언제나 금액 고르기를 거친다 (첫 리포트·예전에 결제한 메일함도). 0원을 고르면 바로 열린다
    report.paid = False
    print(f"[billing] new report {report.id} account={bool(user)}")
    # 분석이 끝나면 결과를 DB에 쓴다 (서버를 다시 켜도 남게)
    # 분석이 끝나면 결과를 DB에 쓰고, 결제 전에 PDF까지 만들어 둔다
    def on_done(_data: Dict[str, Any]) -> None:
        report.save()
        report.prepare_pdf()

    report.job = start_sync(cred, MAX_PER_FOLDER, owner_id=0, on_done=on_done)
    _reports[report.id] = report
    report.save()
    return {"id": report.id}


@app.post("/api/reports/sample")
def sample_report():
    if not SAMPLE_ENABLED:
        raise ApiError(404, "샘플이 꺼져 있어요.")
    _purge()
    data = json.loads((HERE / "sample_report.json").read_text(encoding="utf-8"))
    report = Report("sample@idly.kr", None, data=data)
    # 샘플은 결제 후 받게 될 전체 리포트를 그대로 보여준다
    report.paid = True
    _reports[report.id] = report
    return {"id": report.id}


@app.get("/api/reports/{report_id}")
def report_status(report_id: str, request: Request):
    report = _get(report_id, request)
    job = report.job.to_dict() if report.job else {}
    data = report.data
    return {
        "id": report.id,
        "email": report.email,
        "status": report.status,
        "step": job.get("step"),
        "step_done": job.get("step_done"),
        "step_total": job.get("step_total"),
        "total": job.get("total"),
        "fetched": job.get("fetched"),
        "error": job.get("error") or ("서버가 다시 시작되면서 진행 중이던 분석이 멈췄어요." if report.interrupted else None),
        "debug": job.get("debug") if DEBUG else None,
        "paid": _open(report),
        "sample": report.sample,
        **prices(),
        "summary": summarize(data) if data is not None else None,
    }


class CheckoutBody(BaseModel):
    amount: int


# 금액 고르기: 0원이면 바로 열고, 그 밖의 금액은 할인 코드를 붙인 Paddle 결제창을 연다 (열리는 것은 웹훅이 확인한 뒤)
@app.post("/api/reports/{report_id}/checkout")
def checkout(report_id: str, body: CheckoutBody, request: Request):
    user = _user(request)
    report = _get(report_id, request)
    if report.data is None:
        raise ApiError(409, "아직 분석이 끝나지 않았어요.")
    if _open(report):
        return {"paid": True}
    if body.amount not in prices()["amounts"]:
        raise ApiError(400, "고를 수 없는 금액이에요.")
    if body.amount == FREE_AMOUNT or PAYMENT_MODE == "mock":
        report.paid = True
        report.save()
        print(f"[billing] chose {body.amount} report={report.id} mode={PAYMENT_MODE}")
        return {"paid": True}
    try:
        options = billing.checkout_options(report.id, (user or {}).get("id") or "", (user or {}).get("email"), body.amount)
    except billing.BillingError as e:
        raise ApiError(502, "결제창을 열지 못했어요. 잠시 후 다시 시도해주세요.", {"error": str(e)})
    return {"paid": False, "paddle": options}


@app.post("/api/webhooks/paddle")
async def paddle_webhook(request: Request):
    raw = await request.body()
    if not billing.verify_signature(raw, request.headers.get("Paddle-Signature", "")):
        print("[billing] webhook signature mismatch")
        return JSONResponse({"detail": "invalid signature"}, status_code=401)
    event = billing.parse_webhook(raw)
    if event is None:
        return {"ok": True, "ignored": True}
    # 환불에는 custom data가 없다: 결제 기록에서 그 거래가 연 리포트를 찾는다
    report = _reports.get(event["report_id"] or db.payment_report(event["order_id"]) or "")
    if report is None or (event["user_id"] and event["user_id"] != report.user_id):
        print(f"[billing] webhook for unknown report {event}")
        return {"ok": True, "ignored": True}
    if event["status"] in ("paid", "refunded"):
        changed = db.record_payment(event["order_id"], report.id, report.user_id, event["status"],
                                    event["amount"], event["currency"], event["event"])
        # 같은 메일함의 다른 리포트도 같이 열거나 잠근다
        # 게스트 리포트는 결제한 그 리포트만 (DB의 record_payment와 같은 기준)
        for other in _reports.values():
            if other is report or (report.user_id and _same_owner(other, report) and other.email.lower() == report.email.lower()):
                other.paid = event["status"] == "paid"
        print(f"[billing] {event['event']} order={event['order_id']} report={report.id} paid={report.paid} "
              f"env={billing.ENVIRONMENT} changed={changed}")
    return {"ok": True}


# 개발용 결제 완료 처리
@app.post("/api/reports/{report_id}/dev-confirm")
def dev_confirm(report_id: str, request: Request):
    """개발용: 로컬에서는 결제사 웹훅이 들어올 수 없으니 결제 완료를 흉내 낸다 (IDLY_DEBUG=1일 때만)."""
    if not DEBUG:
        raise ApiError(404, "없는 기능이에요.")
    report = _get(report_id, request)
    db.record_payment(f"dev-{report.id}", report.id, report.user_id, "paid", billing.AMOUNTS[0], "KRW", "dev_confirm")
    for other in _reports.values():
        if other is report or (report.user_id and _same_owner(other, report) and other.email.lower() == report.email.lower()):
            other.paid = True
    return {"paid": True}


@app.post("/api/guest/claim")
def claim_guest(request: Request):
    """로그인하면 이 브라우저에서 로그인 없이 만든 리포트를 계정으로 옮긴다."""
    user = _require_user(request, terms=False)
    guest = _guest(request)
    if guest is None:
        return {"moved": 0}
    moved = db.claim_guest_reports(guest, user["id"])
    for rid in moved:
        report = _reports.get(rid)
        if report:
            report.user_id, report.guest = user["id"], None
    return {"moved": len(moved)}


@app.get("/api/reports/{report_id}/view")
def report_view(report_id: str, request: Request):
    """화면에 끼워 넣을 리포트 HTML 조각. 결제 전에는 요약 카드와 숫자만 준다."""
    report = _get(report_id, request)
    if report.data is None:
        raise ApiError(409, "아직 분석이 끝나지 않았어요.")
    opened = _open(report)
    return {"paid": opened, "html": render_fragment(report.data, report.created, full=opened)}


@app.get("/api/reports/{report_id}/pdf")
def report_pdf(report_id: str, request: Request):
    report = _paid(report_id, request)
    name = f"IDly-report-{report.created:%Y%m%d}.pdf"
    return Response(report.pdf(), media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


# --- 약관·정책 페이지 --------------------------------------------------------------

LEGAL_PAGES = {"terms": "이용약관", "privacy": "개인정보처리방침", "refund": "환불 정책", "pricing": "가격 안내"}


# 약관·가격 페이지는 화면(static/analytics.js)과 따로 그려지므로 통계 스크립트를 직접 넣는다 (주소에 개인정보가 없어 자동 page_view를 쓴다)
GA_SNIPPET = f"""<script async src="https://www.googletagmanager.com/gtag/js?id={escape(GA_ID)}"></script>
<script>window.dataLayer=window.dataLayer||[];function gtag(){{dataLayer.push(arguments)}}gtag("js",new Date());
gtag("config",{json.dumps(GA_ID)},{{allow_google_signals:false,allow_ad_personalization_signals:false}});</script>""" if GA_ID else ""


# 결제사(Paddle) 심사에 내는 가격 페이지. 약관 페이지와 같은 틀을 쓴다
@app.get("/pricing", response_class=HTMLResponse)
def pricing():
    return legal("pricing")


@app.get("/legal/{page}", response_class=HTMLResponse)
def legal(page: str):
    if page not in LEGAL_PAGES:
        raise ApiError(404, "없는 페이지예요.")
    body = (HERE / "static" / "legal" / f"{page}.html").read_text(encoding="utf-8")
    # {{name}} 같은 자리에 사업자 정보·가격을 넣는다 (비어 있으면 '준비 중')
    fields = {**BUSINESS, "price": f"₩{PRICE:,}"}
    body = re.sub(r"\{\{(\w+)\}\}", lambda m: escape(fields.get(m.group(1)) or "준비 중"), body)
    return HTMLResponse(f"""<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>{LEGAL_PAGES[page]} · IDly</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css">
<link rel="stylesheet" href="/static/style.css?v={asset_version()}">{GA_SNIPPET}</head>
<body><div class="app"><main class="screen legal">
<header class="bar-head"><a class="back" href="/" aria-label="처음으로"><img src="/static/assets/ic-back.svg" alt="" width="13.3333" height="13.3095"></a>
<h2 class="head-title">{LEGAL_PAGES[page]}</h2></header>
<article class="content legal-body">{body}</article></main></div></body></html>""")


# --- 웹 화면 -----------------------------------------------------------------------

# 화면 파일이 바뀌면 브라우저가 바로 새 파일을 받게 한다 (예전 화면이 캐시에 남아 없는 주소를 부르지 않게).
# 서버를 켤 때 한 번만 재면 서버를 다시 켜지 않고 파일만 바꿨을 때 새 HTML과 예전 CSS가 섞여 화면이 깨진다: 요청마다 잰다
def asset_version() -> str:
    return str(int(max(f.stat().st_mtime for f in (HERE / "static").glob("*.*"))))


@app.get("/")
def index():
    html = (HERE / "static" / "index.html").read_text(encoding="utf-8")
    version = asset_version()
    for name in ("style.css", "report.css", "landing.css", "landing.js", "analytics.js", "app.js"):
        html = html.replace(f"/static/{name}", f"/static/{name}?v={version}")
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


app.mount("/static", StaticFiles(directory=HERE / "static"), name="static")

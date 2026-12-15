
import asyncio
import logging
from threading import Thread

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.responses import FileResponse
from fastapi.responses import JSONResponse
from pathlib import Path
from sqlalchemy.orm import Session

from app.database import get_db, SessionLocal
from app.models.order import Order
from app.schemas.order_schema import (
    OrderCreateSchema,
    AutomationRunSchema,
    OrderResponseSchema,
    OrderStatusSchema,
    AddressSelectionSchema,
    ProviderSelectionSchema,
    DecisionRequestSchema,
)
from app.services.order_automation_service import execute_order_automation
from app.services.address_session_manager import address_session_manager
from app.services.websocket_manager import order_websocket_manager
from app.services.rsa_encryption_service import KEY_DIR

from app.schemas.order_schema import ProviderAcknowledgementSchema


router = APIRouter(prefix="/api/orders", tags=["Orders"])
logger = logging.getLogger(__name__)

def _publish_order_event(order_id: str, event: str, **data) -> None:
    """
    Publish a safe lifecycle event without affecting order automation
    if a WebSocket connection is unavailable.
    """
    try:
        if event != "browser_preview":
            logger.info(
                "event=%s message=%s",
                event,
                _safe_log_text(data.get("message") or ""),
                extra={
                    "order_id": order_id,
                    "stage": data.get("stage") or data.get("automation_status") or "-",
                },
            )
        order_websocket_manager.publish(
            order_id,
            {
                "event": event,
                "order_id": order_id,
                **data,
            },
        )
    except Exception:
        # WebSocket notification failures must never stop an order.
        pass


def _safe_log_text(value) -> str:
    text = " ".join(str(value or "").split())
    for token in ("password", "ssn", "dob", "cvv", "card", "token", "secret"):
        text = text.replace(token, "[REDACTED]")
    return text[:500]

def _worker(
    order_id: str,
    run_request: AutomationRunSchema,
    session,
):
    db = SessionLocal()
    order = None

    try:
        _publish_order_event(
            order_id,
            "automation_started",
            automation_status="RUNNING",
            message="Order automation has started.",
        )
        order = (
            db.query(Order)
            .filter(Order.order_id == order_id)
            .first()
        )

        if not order:
            raise RuntimeError("Order not found by automation worker.")

        def state_callback(state):
            if state == "STOPPING":
                order.status = "CANCELLED"
            order.automation_status = state
            db.commit()
            _publish_order_event(
                order_id,
                f"automation_{state.lower()}",
                automation_status=state,
                message=f"Automation state: {state}.",
            )

        session.set_state_callback(state_callback)
        
        def event_callback(event_data):
            session.wait_if_paused()
            if not isinstance(event_data, dict):
                return

            event_name = event_data.get("event")

            if not event_name:
                return

            if event_name == "browser_preview":
                session.preview_available = bool(event_data.get("available"))
                session.preview_protected = bool(event_data.get("protected"))

            event_payload = {
                key: value
                for key, value in event_data.items()
                if key != "event"
            }

            _publish_order_event(
                order_id,
                event_name,
                **event_payload,
            )

        def address_callback(suggestions):
            order.status = "ADDRESS_SELECTION_REQUIRED"
            order.automation_status = "ADDRESS_SELECTION_REQUIRED"
            db.commit()

            _publish_order_event(
                order_id,
                "caller_decision_required",
                decision_type="ADDRESS_SELECTION",
                message="Address selection is required.",
                available_options=suggestions,
            )

            selected_id = session.publish_and_wait(
                suggestions,
                timeout=600,
            )

            _publish_order_event(
                order_id,
                "caller_decision_received",
                decision_type="ADDRESS_SELECTION",
            )

            if selected_id != "NONE_OF_THESE":
                order.status = "IN_PROGRESS"
                order.automation_status = "IN_PROGRESS"
                db.commit()

                _publish_order_event(
                    order_id,
                    "automation_resumed",
                    stage="ADDRESS_SELECTION",
                    message="Automation resumed after address selection.",
                )

            return selected_id

        def provider_callback(providers):
            order.status = "PROVIDER_SELECTION_REQUIRED"
            order.automation_status = "PROVIDER_SELECTION_REQUIRED"
            db.commit()

            _publish_order_event(
                order_id,
                "caller_decision_required",
                decision_type="PROVIDER_SELECTION",
                message="Provider selection is required.",
                available_options=providers,
            )

            selected_provider = session.publish_providers_and_wait(
                providers,
                timeout=600,
            )

            _publish_order_event(
                order_id,
                "caller_decision_received",
                decision_type="PROVIDER_SELECTION",
            )

            order.status = "IN_PROGRESS"
            order.automation_status = "IN_PROGRESS"
            db.commit()

            _publish_order_event(
                order_id,
                "automation_resumed",
                stage="PROVIDER_SELECTION",
                message="Automation resumed after provider selection.",
            )

            return selected_provider

        def provider_acknowledgement_callback(acknowledgement):
            order.status = "PROVIDER_ACKNOWLEDGEMENT_REQUIRED"
            order.automation_status = "PROVIDER_ACKNOWLEDGEMENT_REQUIRED"
            db.commit()

            _publish_order_event(
                order_id,
                "caller_decision_required",
                decision_type="PROVIDER_ACKNOWLEDGEMENT",
                message="Provider acknowledgement is required.",
                acknowledgement=acknowledgement,
            )

            try:
                confirmed = session.publish_acknowledgement_and_wait(
                    acknowledgement,
                    timeout=600,
                )

                _publish_order_event(
                    order_id,
                    "caller_decision_received",
                    decision_type="PROVIDER_ACKNOWLEDGEMENT",
                    confirmed=confirmed,
                )

                if not confirmed:
                    order.status = "MANUAL_REVIEW_REQUIRED"
                    order.automation_status = "MANUAL_REVIEW_REQUIRED"
                    db.commit()
                else:
                    _publish_order_event(
                        order_id,
                        "automation_resumed",
                        stage="PROVIDER_ACKNOWLEDGEMENT",
                        message="Automation resumed after provider acknowledgement.",
                    )

                return confirmed

            finally:
                if order.status != "MANUAL_REVIEW_REQUIRED":
                    order.status = "IN_PROGRESS"
                    order.automation_status = "IN_PROGRESS"
                    db.commit()

        def decision_callback(decision):
            order.status = "IN_PROGRESS"
            order.automation_status = "DECISION_REQUIRED"
            db.commit()

            _publish_order_event(
                order_id,
                "caller_decision_required",
                decision_type=decision.get("decision_type"),
                scenario=decision.get("scenario"),
                stage=decision.get("stage"),
                message=decision.get("message"),
                portal_message=decision.get("portal_message"),
                available_options=decision.get("available_options", []),
            )

            try:
                selected_option_id = session.publish_decision_and_wait(
                    decision,
                    timeout=600,
                )

                selected_input_values = (
                    session.take_selected_decision_input_values()
                )

                decision_callback.last_input_values = selected_input_values

                _publish_order_event(
                    order_id,
                    "caller_decision_received",
                    decision_type=decision.get("decision_type"),
                    selected_option_id=selected_option_id,
                )

                _publish_order_event(
                    order_id,
                    "automation_resumed",
                    stage=decision.get("stage"),
                    message="Automation resumed after caller decision.",
                )

                return selected_option_id

            finally:
                if order.status != "MANUAL_REVIEW_REQUIRED":
                    order.status = "IN_PROGRESS"
                    order.automation_status = "IN_PROGRESS"
                    db.commit()

        decision_callback.last_input_values = {}

        def persist_customer_correction(*, last_name):

            corrected_last_name = str(
                last_name or ""
            ).strip()

            if not corrected_last_name:
                raise ValueError(
                    "Corrected customer last name is required."
                )

            # Create a new dictionary so SQLAlchemy detects
            # the JSON column update.
            updated_customer_data = dict(
                order.customer_data or {}
            )

            updated_customer_data["last_name"] = (
                corrected_last_name
            )

            order.customer_data = updated_customer_data

            db.commit()

            _publish_order_event(
                order_id,
                "customer_information_updated",
                stage="BASIC_INFORMATION",
                updated_fields=["last_name"],
                message="Customer last name updated successfully.",
            )


        decision_callback.persist_customer_correction = (
            persist_customer_correction
        )

        # Execute the existing automation workflow.
        result = execute_order_automation(
            db=db,
            order=order,
            run_request=run_request,
            address_selection_callback=address_callback,
            provider_selection_callback=provider_callback,
            provider_acknowledgement_callback=(
                provider_acknowledgement_callback
            ),
            decision_callback=decision_callback,
            event_callback=event_callback,
            pause_callback=session.wait_if_paused,
        )

        # Preserve the complete structured result.
        if not isinstance(result, dict):
            raise RuntimeError(
                "Automation service returned an invalid result."
            )

        final_status = (
            result.get("status")
            or result.get("automation_status")
            or "FAILED"
        )

        final_automation_status = (
            result.get("automation_status")
            or final_status
        )

        order.status = final_status
        order.automation_status = final_automation_status
        db.commit()

        # Publish the original result, including portal and error details.
        session.finish(result)

        _publish_order_event(
            order_id,
            "automation_completed",
            status=result.get("status"),
            automation_status=result.get("automation_status"),
            message=result.get("message"),
        )

    except Exception as exc:
        db.rollback()

        # Do not expose raw exception text because it could contain
        # sensitive identity or payment information.
        error_type = type(exc).__name__

        safe_result = {
            "status": "FAILED",
            "automation_status": "FAILED",
            "message": (
                "The automation worker encountered an unexpected error. "
                "Manual investigation may be required."
            ),
            "error": (
                "Unexpected worker error. "
                "Check the backend logs using the error type."
            ),
            "error_type": error_type,
            "scenario": None,
            "stage": None,
            "portal_message": None,
            "portal_order_id": None,
            "current_url": None,
            "steps": [],
            "screenshot": None,
        }

        try:
            order = (
                db.query(Order)
                .filter(Order.order_id == order_id)
                .first()
            )

            if order:
                order.status = "FAILED"
                order.automation_status = "FAILED"
                db.commit()

        except Exception:
            db.rollback()

        _publish_order_event(
            order_id,
            "automation_failed",
            status=safe_result.get("status"),
            automation_status=safe_result.get("automation_status"),
            message=safe_result.get("message"),
            error_type=safe_result.get("error_type"),
        )

        session.finish(safe_result)

    finally:
        db.close()


def _response(
    order,
    result=None,
    suggestions=None,
    providers=None,
    decision=None,
):
    result = result or {}

    if suggestions is not None:
        message = "Choose one of the suggested addresses to continue."

    elif providers is not None:
        message = "Confirm an available provider to continue."

    elif decision:
        message = decision.get(
            "message",
            "A decision is required.",
        )

    else:
        message = (
            result.get("message")
            or result.get("confirmation_message")
            or f"Automation status: {order.automation_status}."
        )

    return {
        "order_id": order.order_id,
        "status": order.status,
        "message": message,
        "automation_status": order.automation_status,

        # Automation result
        "portal_order_id": result.get("portal_order_id"),
        "current_url": result.get("current_url"),
        "steps": result.get("steps", []),
        "error": result.get("error"),
        "error_type": result.get("error_type"),
        "screenshot": (
            f"/api/orders/{order.order_id}/preview"
            if result.get("screenshot") else None
        ),

        # Address/provider decisions
        "address_suggestions": suggestions,
        "available_providers": providers,

        # Scenario and portal details
        "scenario": (
            decision.get("scenario")
            if decision else result.get("scenario")
        ),
        "stage": (
            decision.get("stage")
            if decision else result.get("stage")
        ),
        "portal_message": (
            decision.get("portal_message")
            if decision else result.get("portal_message")
        ),

        # General decision details
        "decision_type": (
            decision.get("decision_type") if decision else None
        ),
        "available_options": (
            decision.get("available_options") if decision else None
        ),
        "decision_required": decision is not None,
    }



@router.get("/security/public-key", tags=["Security"])
def get_public_key():
    key_path = KEY_DIR / "public_key.pem"

    if not key_path.is_file():
        raise HTTPException(
            status_code=500,
            detail="Encryption public key is not configured.",
        )

    return {
        "algorithm": "RSA-OAEP-SHA256",
        "public_key": key_path.read_text(encoding="utf-8"),
    }


@router.post(
    "/create",
    response_model=OrderResponseSchema,
    status_code=status.HTTP_201_CREATED,
)
def create_order(
    request: OrderCreateSchema,
    db: Session = Depends(get_db),
):
    try:
        new_order = Order(
            customer_data=request.customer.model_dump(),
            service_address=request.service_address.model_dump(),
            order_data=request.order.model_dump(),
            qualification=request.qualification.model_dump(),
            installation=request.installation.model_dump(),
            disclosures=request.disclosures.model_dump(),
            encrypted_ssn=None,
            encrypted_dob=None,
            encrypted_payment_data=None,
            status="RECEIVED",
            automation_status="PENDING",
        )

        db.add(new_order)
        db.commit()
        db.refresh(new_order)

        return {
            "order_id": new_order.order_id,
            "status": new_order.status,
            "message": "Order created. Submit encrypted sensitive details to start automation.",
            "automation_status": new_order.automation_status,
        }

    except Exception:
        db.rollback()
        raise HTTPException(
            status_code=500,
            detail="Unable to create the order.",
        ) from None


@router.post(
    "/{order_id}/run",
    response_model=OrderResponseSchema,
)
def run_order_automation(
    order_id: str,
    request: AutomationRunSchema,
    db: Session = Depends(get_db),
):
    order = (
        db.query(Order)
        .filter(Order.order_id == order_id)
        .first()
    )

    if not order:
        raise HTTPException(
            status_code=404,
            detail="Order not found.",
        )

    if order.automation_status != "PENDING":
        raise HTTPException(
            status_code=409,
            detail="Automation has already started or requires manual review.",
        )

    try:
        session = address_session_manager.create(order_id)

        order.status = "IN_PROGRESS"
        order.automation_status = "IN_PROGRESS"
        db.commit()

        worker = Thread(
            target=_worker,
            args=(
                order_id,
                request.model_copy(deep=True),
                session,
            ),
            daemon=True,
        )
        worker.start()

        # Return the bound order/session immediately. Authentication and all
        # portal work continue in the worker and are recovered through status
        # and the order WebSocket; a password prompt must never hold this HTTP
        # request open.
        return _response(
            order,
            result={
                "status": "IN_PROGRESS",
                "message": "Automation started. Follow execution status on the dashboard.",
            },
        )

    except Exception:
        db.rollback()
        address_session_manager.remove(order_id)

        raise HTTPException(
            status_code=500,
            detail="Unable to start order automation.",
        ) from None


@router.post("/{order_id}/address-selection")
def select_address(
    order_id: str,
    request: AddressSelectionSchema,
    db: Session = Depends(get_db),
):
    order = (
        db.query(Order)
        .filter(Order.order_id == order_id)
        .first()
    )

    if not order:
        raise HTTPException(
            status_code=404,
            detail="Order not found.",
        )

    if order.automation_status != "ADDRESS_SELECTION_REQUIRED":
        raise HTTPException(
            status_code=409,
            detail="This order is not waiting for an address selection.",
        )

    session = address_session_manager.get(order_id)

    if not session:
        raise HTTPException(
            status_code=409,
            detail="The pending browser session is no longer available.",
        )

    try:
        session.choose(request.suggestion_id)

    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=str(exc),
        ) from None

    if request.suggestion_id == "NONE_OF_THESE":
        return {
            "order_id": order_id,
            "message": "Address rejected. Automation will stop for manual review.",
            "automation_status": "ADDRESS_SELECTION_REQUIRED",
        }

    return {
        "order_id": order_id,
        "message": "Address selection received. The existing browser session is continuing.",
        "automation_status": "IN_PROGRESS",
    }

@router.post("/{order_id}/provider-selection")
def select_provider(
    order_id: str,
    request: ProviderSelectionSchema,
    db: Session = Depends(get_db),
):
    order = (
        db.query(Order)
        .filter(Order.order_id == order_id)
        .first()
    )

    if not order:
        raise HTTPException(
            status_code=404,
            detail="Order not found.",
        )

    if order.automation_status != "PROVIDER_SELECTION_REQUIRED":
        raise HTTPException(
            status_code=409,
            detail="This order is not waiting for provider confirmation.",
        )

    session = address_session_manager.get(order_id)

    if not session:
        raise HTTPException(
            status_code=409,
            detail="The pending browser session is no longer available.",
        )

    try:
        session.choose_provider(request.provider)

    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=str(exc),
        ) from None

    return {
        "order_id": order_id,
        "message": (
            "Provider confirmation received. "
            "The existing browser session is continuing."
        ),
        "automation_status": "IN_PROGRESS",
    }


@router.post(
    "/{order_id}/decision",
    response_model=OrderResponseSchema,
)
def submit_order_decision(
    order_id: str,
    request: DecisionRequestSchema,
    db: Session = Depends(get_db),
):
    order = (
        db.query(Order)
        .filter(Order.order_id == order_id)
        .first()
    )

    if not order:
        raise HTTPException(
            status_code=404,
            detail="Order not found.",
        )

    if order.automation_status != "DECISION_REQUIRED":
        raise HTTPException(
            status_code=409,
            detail="This order is not waiting for a decision.",
        )

    session = address_session_manager.get(order_id)

    if session is None:
        raise HTTPException(
            status_code=409,
            detail="The pending browser session is no longer available.",
        )

    try:
        session.choose_decision(
            request.option_id,
            request.input_values,
        )

    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=str(exc),
        ) from None

    return {
        "order_id": order.order_id,
        "status": "IN_PROGRESS",
        "message": "Decision received. The existing browser session is continuing.",
        "automation_status": "IN_PROGRESS",
    }

@router.post("/{order_id}/provider-acknowledgement")
def submit_provider_acknowledgement(
    order_id: str,
    request: ProviderAcknowledgementSchema,
    db: Session = Depends(get_db),
):
    order = (
        db.query(Order)
        .filter(Order.order_id == order_id)
        .first()
    )

    if not order:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Order not found.",
        )

    if order.automation_status != "PROVIDER_ACKNOWLEDGEMENT_REQUIRED":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="No ProviderXX acknowledgement is currently pending.",
        )

    session = address_session_manager.get(order_id)

    if session is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Automation session not found.",
        )

    try:
        session.choose_acknowledgement(request.confirmed)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(exc),
        ) from exc

    return {
        "order_id": order_id,
        "automation_status": (
            "IN_PROGRESS"
            if request.confirmed
            else "MANUAL_REVIEW_REQUIRED"
        ),
        "message": (
            "ProviderXX acknowledgement confirmed."
            if request.confirmed
            else "ProviderXX acknowledgement declined. "
                 "The order will not continue."
        ),
    }


@router.get(
    "/{order_id}/status",
    response_model=OrderStatusSchema,
)
def get_order_status(
    order_id: str,
    db: Session = Depends(get_db),
):
    order = (
        db.query(Order)
        .filter(Order.order_id == order_id)
        .first()
    )

    if not order:
        raise HTTPException(
            status_code=404,
            detail="Order not found.",
        )

    session = address_session_manager.get(order_id)

    suggestions = None
    providers = None
    decision = None
    result = {}

    if session:
        # Return the completed automation result when available.
        if session.completed:
            result = session.result or {}

        # Return pending caller decisions while the worker is waiting.
        elif session.published:
            if session.pending_type == "ADDRESS":
                suggestions = session.suggestions

            elif session.pending_type == "PROVIDER":
                providers = session.providers

            elif session.pending_type == "DECISION":
                decision = session.get_pending_decision()

    response = _response(
        order=order,
        result=result,
        suggestions=suggestions,
        providers=providers,
        decision=decision,
    )

    response["created_at"] = (
        order.created_at.isoformat()
        if order.created_at else None
    )

    if session and session.preview_available and not session.preview_protected:
        response["screenshot"] = f"/api/orders/{order_id}/preview"
    if session:
        response["preview_available"] = bool(session.preview_available)
        response["preview_protected"] = bool(session.preview_protected)
        response["execution_started_at"] = session.execution_started_at.isoformat()
        response["execution_finished_at"] = (
            session.execution_finished_at.isoformat()
            if session.execution_finished_at else None
        )

    return response


@router.get("/{order_id}/preview")
def get_safe_preview(order_id: str):
    session = address_session_manager.get(order_id)
    data_root = Path("portal_data").resolve()
    if session and session.preview_available and not session.preview_protected:
        candidate = Path("portal_data") / f"preview_{order_id}.png"
    else:
        if session and session.preview_protected:
            return JSONResponse({"available": False, "protected": True})
        result = session.result if session and session.completed else None
        screenshot = result.get("screenshot") if isinstance(result, dict) else None
        if not screenshot:
            return JSONResponse({"available": False, "protected": False})
        candidate = Path(screenshot)
    candidate = candidate.resolve()
    if data_root not in candidate.parents or candidate.suffix.lower() != ".png":
        return JSONResponse({"available": False, "protected": False})
    if not candidate.is_file():
        if session:
            session.preview_available = False
        return JSONResponse({"available": False, "protected": False})
    return FileResponse(candidate, media_type="image/png")


def _control_automation(order_id: str, action: str, db: Session):
    order = db.query(Order).filter(Order.order_id == order_id).first()
    if not order:
        raise HTTPException(status_code=404, detail="Order not found.")
    session = address_session_manager.get(order_id)
    if not session or order.automation_status not in {
        "IN_PROGRESS", "RUNNING", "DECISION_REQUIRED", "ADDRESS_SELECTION_REQUIRED",
        "PROVIDER_SELECTION_REQUIRED", "PROVIDER_ACKNOWLEDGEMENT_REQUIRED", "PAUSING", "PAUSED", "AUTHENTICATION_REQUIRED",
    }:
        raise HTTPException(status_code=409, detail="No active automation session.")
    try:
        getattr(session, action)()
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    if action == "pause":
        order.automation_status = "PAUSING"
    elif action == "resume":
        order.automation_status = "IN_PROGRESS"
    else:
        order.status = "CANCELLED"
        order.automation_status = "CANCELLED"
    db.commit()
    event_name = {"pause": "automation_paused", "resume": "automation_resumed", "stop": "automation_stopped"}[action]
    _publish_order_event(order_id, event_name, automation_status=order.automation_status,
                         message=f"Automation {action} requested.")
    return _response(order, result={"status": order.automation_status, "portal_order_id": None})


@router.post("/{order_id}/pause", response_model=OrderResponseSchema)
def pause_order_automation(order_id: str, db: Session = Depends(get_db)):
    return _control_automation(order_id, "pause", db)


@router.post("/{order_id}/resume", response_model=OrderResponseSchema)
def resume_order_automation(order_id: str, db: Session = Depends(get_db)):
    return _control_automation(order_id, "resume", db)


@router.post("/{order_id}/stop", response_model=OrderResponseSchema)
def stop_order_automation(order_id: str, db: Session = Depends(get_db)):
    return _control_automation(order_id, "stop", db)


@router.websocket("/{order_id}/ws")
async def order_websocket(
    websocket: WebSocket,
    order_id: str,
):
    """
    Establish an order-specific WebSocket connection.

    This endpoint currently handles connection management only.
    Automation events will be published in the next stage.
    """

    db = SessionLocal()

    try:
        order = (
            db.query(Order)
            .filter(Order.order_id == order_id)
            .first()
        )

        order_exists = order is not None

    finally:
        db.close()

    if not order_exists:
        await websocket.accept()

        await websocket.send_json({
            "event": "error",
            "order_id": order_id,
            "message": "Order not found.",
        })

        await websocket.close(code=4404)
        return

    client = await order_websocket_manager.connect(
        order_id,
        websocket,
    )

    # Confirm successful connection to the client.
    await websocket.send_json({
        "event": "connected",
        "order_id": order_id,
        "message": "WebSocket connection established.",
    })

    async def send_events():
        while True:
            event = await client.queue.get()
            await websocket.send_json(event)

    async def receive_messages():
        while True:
            # Receive client messages to detect disconnects.
            await websocket.receive_text()

    sender_task = asyncio.create_task(send_events())
    receiver_task = asyncio.create_task(receive_messages())

    tasks = [sender_task, receiver_task]

    try:
        await asyncio.wait(
            tasks,
            return_when=asyncio.FIRST_COMPLETED,
        )

    except WebSocketDisconnect:
        pass

    except Exception:
        # A disconnected or failed WebSocket must not affect
        # the background order automation.
        pass

    finally:
        for task in tasks:
            if not task.done():
                task.cancel()

        await asyncio.gather(
            *tasks,
            return_exceptions=True,
        )

        order_websocket_manager.disconnect(
            order_id,
            client,
        )


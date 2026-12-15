
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from pathlib import Path

from app.routes.order_routes import router as order_router
from app.routes.automation_routes import router as automation_router
from app.services.database_service import create_database_tables
from app.routes.secure_data_routes import router as secure_data_router

from app.routes.client_automation_routes import (
    router as client_automation_router,
)
from app.logging_config import configure_logging

configure_logging()

app = FastAPI(
    title="Internet Order Automation API",
    description="Customer order management and browser automation",
    version="1.0.0"
)


@app.on_event("startup")
def startup_event():
    configure_logging()
    create_database_tables()


app.include_router(order_router)
app.include_router(automation_router)
app.include_router(secure_data_router)
app.include_router(client_automation_router)
app.mount("/static", StaticFiles(directory=Path(__file__).parent / "static", html=True), name="static")


@app.get("/")
def home():
    return {
        "message": "Internet Order Automation API is running"
    }


@app.get("/health")
def health_check():
    return {
        "status": "healthy"
    }

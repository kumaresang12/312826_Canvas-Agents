"""LangGraph Agent - WSER"""
import os
from pathlib import Path
from typing import TypedDict, Annotated, Sequence
from langgraph.graph import StateGraph, END
from langchain_core.messages import HumanMessage, SystemMessage, BaseMessage
from langchain_litellm import ChatLiteLLM



SYSTEM_INSTRUCTIONS = (Path(__file__).parent / "instructions.md").read_text(encoding="utf-8") if (Path(__file__).parent / "instructions.md").exists() else ""

class AgentState(TypedDict):
    messages: Annotated[Sequence[BaseMessage], lambda x, y: list(x) + list(y)]

tools = []

# Read LLM configuration from environment variables (set at runtime)
llm_proxy_url = os.environ.get("LLM_PROXY_URL", "http://localhost:4000")
llm_proxy_api_key = os.environ.get("LLM_PROXY_API_KEY", "")
llm = ChatLiteLLM(model="openai/bedrock-claude-haiku-4-5", api_base=llm_proxy_url, api_key=llm_proxy_api_key, temperature=0.7)
llm_with_tools = llm

def agent_node(state: AgentState) -> dict:
    messages = [SystemMessage(content=SYSTEM_INSTRUCTIONS)] + list(state["messages"]) if SYSTEM_INSTRUCTIONS else list(state["messages"])
    response = llm.invoke(messages)
    return {"messages": [response]}


def build_graph() -> StateGraph:
    graph = StateGraph(AgentState)
    graph.add_node("agent", agent_node)
    graph.add_edge("agent", END)
    graph.set_entry_point("agent")
    return graph.compile()

agent_graph = build_graph()

async def run_agent(query: str, session_id: str = None, token: str = None) -> dict:
    
    result = await agent_graph.ainvoke({"messages": [HumanMessage(content=query)]})
    return {"response": result["messages"][-1].content}

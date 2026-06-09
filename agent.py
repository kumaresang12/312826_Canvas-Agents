"""LangGraph Agent - Incident Response Agent-sanity9-jun"""
import os
from pathlib import Path
from typing import TypedDict, Annotated, Sequence
from langgraph.graph import StateGraph, END
from langchain_core.messages import HumanMessage, AIMessage, SystemMessage, BaseMessage, ToolMessage
from langchain_litellm import ChatLiteLLM

from langgraph.prebuilt import ToolNode, tools_condition
from em_tool import search_knowledge_base, set_subject_token

SYSTEM_INSTRUCTIONS = (Path(__file__).parent / "instructions.md").read_text(encoding="utf-8") if (Path(__file__).parent / "instructions.md").exists() else ""

class AgentState(TypedDict):
    messages: Annotated[Sequence[BaseMessage], lambda x, y: list(x) + list(y)]

tools = [search_knowledge_base]

# Read LLM configuration from environment variables (set at runtime)
llm_proxy_url = os.environ.get("LLM_PROXY_URL", "http://localhost:4000")
llm_proxy_api_key = os.environ.get("LLM_PROXY_API_KEY", "")
llm = ChatLiteLLM(model="openai/bedrock-claude-haiku-4-5", api_base=llm_proxy_url, api_key=llm_proxy_api_key, temperature=0.7)
llm_with_tools = llm.bind_tools(tools)

def agent_node(state: AgentState) -> dict:
    messages = [SystemMessage(content=SYSTEM_INSTRUCTIONS)] + list(state["messages"]) if SYSTEM_INSTRUCTIONS else list(state["messages"])
    response = llm_with_tools.invoke(messages)
    return {"messages": [response]}


def build_graph() -> StateGraph:
    graph = StateGraph(AgentState)
    graph.add_node("agent", agent_node)
    graph.add_node("tools", ToolNode(tools))
    graph.add_conditional_edges("agent", tools_condition)
    graph.add_edge("tools", "agent")
    graph.set_entry_point("agent")
    return graph.compile()

agent_graph = build_graph()

async def run_agent(
    query: str,
    session_id: str = None,
    token: str = None,
    history: list[dict] | None = None,
) -> dict:
    set_subject_token(token)
    prior: list[BaseMessage] = []
    for msg in (history or []):
        if msg.get("role") == "user":
            prior.append(HumanMessage(content=msg.get("content", "")))
        elif msg.get("role") == "assistant":
            prior.append(AIMessage(content=msg.get("content", "")))
    result = await agent_graph.ainvoke({"messages": prior + [HumanMessage(content=query)]})

    # Walk the message trace and pair each tool_call (on AIMessage) with its
    # matching ToolMessage so callers can see what each tool was asked and
    # what it returned. Useful for debugging RAG/EM via the network response.
    tool_calls: list[dict] = []
    tool_results_by_id: dict[str, str] = {}
    for msg in result["messages"]:
        if isinstance(msg, ToolMessage):
            tool_results_by_id[msg.tool_call_id] = str(msg.content)
    for msg in result["messages"]:
        if isinstance(msg, AIMessage):
            for tc in (getattr(msg, "tool_calls", None) or []):
                tc_id = tc.get("id") if isinstance(tc, dict) else getattr(tc, "id", None)
                tc_name = tc.get("name") if isinstance(tc, dict) else getattr(tc, "name", None)
                tc_args = tc.get("args") if isinstance(tc, dict) else getattr(tc, "args", None)
                tool_calls.append({
                    "id": tc_id,
                    "name": tc_name,
                    "args": tc_args,
                    "result": tool_results_by_id.get(tc_id, ""),
                })

    return {"response": result["messages"][-1].content, "tool_calls": tool_calls}

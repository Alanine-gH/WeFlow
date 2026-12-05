import { ArrowRight, AtSign, MessageSquare, Users } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import './ChatAnalyticsHubPage.scss'

function ChatAnalyticsHubPage() {
  const navigate = useNavigate()

  return (
    <div className="analytics-hub">
      <div className="analytics-hub-inner">
        <div className="analytics-hub-hero">
          <h1 className="analytics-hub-title">聊天分析</h1>
          <p className="analytics-hub-desc">
            选择你要进入的分析视角，深入了解关系网络、活跃时段与消息趋势。
          </p>
        </div>

        <div className="analytics-hub-perspectives">
          <div className="analytics-hub-perspectives-label">视角</div>

          <button
            type="button"
            className="analytics-hub-row"
            onClick={() => navigate('/analytics/private')}
          >
            <div className="analytics-hub-row-icon">
              <MessageSquare size={18} />
            </div>
            <div className="analytics-hub-row-body">
              <div className="analytics-hub-row-title">私聊分析</div>
              <div className="analytics-hub-row-desc">查看好友聊天统计、消息趋势、活跃时段与联系人排名。</div>
            </div>
            <ArrowRight size={16} className="analytics-hub-row-arrow" />
          </button>

          <button
            type="button"
            className="analytics-hub-row"
            onClick={() => navigate('/analytics/daily')}
          >
            <div className="analytics-hub-row-icon">
              <AtSign size={18} />
            </div>
            <div className="analytics-hub-row-body">
              <div className="analytics-hub-row-title">每日复盘与 @我 汇总</div>
              <div className="analytics-hub-row-desc">按日期统计私聊回复率、未回复联系人及群聊被 @ 明细，支持一键复制 Markdown 日报。</div>
            </div>
            <ArrowRight size={16} className="analytics-hub-row-arrow" />
          </button>

          <button
            type="button"
            className="analytics-hub-row"
            onClick={() => navigate('/analytics/group')}
          >
            <div className="analytics-hub-row-icon analytics-hub-row-icon--group">
              <Users size={18} />
            </div>
            <div className="analytics-hub-row-body">
              <div className="analytics-hub-row-title">群聊分析</div>
              <div className="analytics-hub-row-desc">查看群成员信息、发言排行、活跃时段和媒体内容统计。</div>
            </div>
            <ArrowRight size={16} className="analytics-hub-row-arrow" />
          </button>
        </div>
      </div>
    </div>
  )
}

export default ChatAnalyticsHubPage
